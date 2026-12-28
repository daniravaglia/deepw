#!/usr/bin/env node
import { createConnection, createServer } from 'node:net';
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { mkdtemp, readFile, realpath, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { startShell } from '../../core/shell.js';

// Only forward file metadata, never Claude's prompt, transcript or tool output.
async function hook(socketPath) {
  process.stdin.setEncoding('utf8');
  let input = '';
  for await (const chunk of process.stdin) input += chunk;
  const {hook_event_name:event, tool_use_id:id, tool_name:tool, tool_input, cwd} = JSON.parse(input);
  const path = tool_input?.file_path ?? tool_input?.notebook_path;
  if (!id || (tool !== 'Bash' && !path)) return;
  const client = createConnection(socketPath);
  client.setTimeout(15000, () => client.destroy());
  const closed = once(client, 'close');
  client.end(JSON.stringify({event, id, tool, path, cwd}));
  client.resume();
  await closed;
}

async function projectPath(root, cwd, name) {
  const file = resolve(cwd, name);
  let parent = file;
  let actual;
  for (;;) {
    try { actual = await realpath(parent); break; }
    catch (error) {
      if (error.code !== 'ENOENT' || parent === dirname(parent)) throw error;
      parent = dirname(parent);
    }
  }
  const path = relative(root, resolve(actual, relative(parent, file)));
  if (path && path !== '..' && !path.startsWith('..' + sep) && !isAbsolute(path)) return path;
}

async function observe(graph, {event, id, tool, path:name, cwd}, shells) {
  if (event === 'PostToolUseFailure') {
    if (tool === 'Bash') {
      const watcher = shells.get(id);
      shells.delete(id);
      graph.end(id);
      if (watcher) await watcher.cancel();
      return;
    }
    return graph.end(id);
  }
  if (tool === 'Bash') {
    if (event === 'PreToolUse') {
      const executable = fileURLToPath(new URL('../../build/codemap-observe', import.meta.url));
      const watcher = await startShell(graph.root, cwd, executable, projectPath);
      shells.set(id, watcher);
      graph.running.set(id, 'Bash');
      graph.notify();
      return;
    }
    const watcher = shells.get(id);
    shells.delete(id);
    graph.end(id);
    if (!watcher) return;
    const time = Date.now();
    for (const change of await watcher.finish()) {
      graph.record({...change, id:`shell-${id}`, time, agent:'claude'});
    }
    return;
  }
  const path = await projectPath(graph.root, cwd, name);
  if (!path) return graph.end(id);
  const read = tool === 'Read';
  if (event === 'PreToolUse') {
    // Use the graph's pre-overwrite snapshot for Edit as well as Write.
    graph.start(id, graph.root, read ? 'read' : 'write', {path});
    return;
  }
  const before = graph.pending.get(id)?.before;
  graph.end(id);
  const time = Date.now();
  if (read) graph.record({type:'read', id, path, time, agent:'claude'});
  else {
    const file = join(graph.root, path);
    const info = await stat(file);
    if (!info.isFile() || info.size > 2 ** 20) return;
    const after = await readFile(file, 'utf8');
    if (after.includes('\\0') || after === before) return;
    graph.record({type:'change', path, time, agent:'claude', before, after, kind:before === null ? 'created' : 'modified'});
  }
}

const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
function settings(socketPath) {
  const command = [process.execPath, import.meta.filename, '--hook', socketPath].map(quote).join(' ');
  const matcher = '^(Read|Edit|Write|NotebookEdit|Bash)$';
  const hooks = {};
  for (const event of ['PreToolUse', 'PostToolUse', 'PostToolUseFailure']) {
    hooks[event] = [{matcher, hooks:[{type:'command', command, timeout:15}]}];
  }
  return JSON.stringify({hooks});
}

async function startClaude(bin, args) {
  const child = spawn(bin, args, {stdio:'inherit'});
  try {
    await once(child, 'spawn');
    return child;
  } catch (error) {
    // Personal profiles may be Bash aliases, not executables on PATH.
    if (error.code !== 'ENOENT' || !/^[a-zA-Z_][\w.-]*$/.test(bin)) throw error;
    return spawn('/bin/bash', ['-ic', `${bin} "$@"`, 'claude-map', ...args], {stdio:'inherit'});
  }
}

async function launch(args) {
  let bin = process.env.CLAUDE_MAP_BIN || 'claude';
  if (args[0] === '--bin') {
    args.shift();
    bin = args.shift();
    if (!bin || bin.startsWith('-')) {
      console.error('Usage: claude-map --bin <command-or-path> [Claude arguments...]');
      process.exitCode = 2;
      return;
    }
  }
  const root = process.cwd();
  const {Graph} = await import('../../core/graph.js');
  const graph = new Graph(root);
  const shells = new Map();
  const dir = await mkdtemp(join(tmpdir(), 'claude-map-'));
  const socketPath = join(dir, 'events.sock');
  const server = createServer({allowHalfOpen:true}, client => {
    client.setEncoding('utf8');
    client.on('error', () => client.destroy());
    client.setTimeout(5000, () => client.destroy());
    let input = '';
    client.on('data', chunk => { input += chunk; });
    client.on('end', async () => {
      try { await observe(graph, JSON.parse(input), shells); }
      catch (error) { console.error('Codemap:', error.message); }
      finally { client.end(); }
    });
  });
  try {
    server.listen(socketPath);
    await once(server, 'listening');
    const url = await graph.open(root);
    console.error(`Codemap: ${url}`);
    if (!process.env.CODEMAP_NO_OPEN) {
      const browser = spawn('xdg-open', [url], {stdio:'ignore', detached:true});
      browser.on('error', () => console.error(`Open ${url} in your browser`));
      browser.unref();
    }
    const claude = await startClaude(bin, ['--settings', settings(socketPath), ...args]);
    // The terminal sends Ctrl-C to both processes; Claude manages cancellation.
    process.on('SIGINT', () => {});
    process.on('SIGTERM', () => claude.kill('SIGTERM'));
    const [code, signal] = await once(claude, 'exit');
    process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1);
  } finally {
    server.close();
    await graph.close();
    await rm(dir, {recursive:true, force:true});
  }
}

if (process.argv[2] === '--hook') {
  // Visualization must never prevent Claude from using a tool.
  await hook(process.argv[3]).catch(error => console.error('Codemap:', error.message));
} else {
  await launch(process.argv.slice(2));
}
