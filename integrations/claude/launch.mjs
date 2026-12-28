#!/usr/bin/env node
import { once } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const mod = fileURLToPath(new URL('./mod', import.meta.url));

async function startClaude(bin, args, env) {
  const child = spawn(bin, args, {stdio:'inherit', env});
  try {
    await once(child, 'spawn');
    return child;
  } catch (error) {
    // Personal profiles may be Bash aliases, not executables on PATH.
    if (error.code !== 'ENOENT' || !/^[a-zA-Z_][\w.-]*$/.test(bin)) throw error;
    return spawn('/bin/bash', ['-ic', `${bin} "$@"`, 'claude-map', ...args], {stdio:'inherit', env});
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
  try {
    const url = await graph.open(root);
    console.error(`Codemap: ${url}`);
    if (!process.env.CODEMAP_NO_OPEN) {
      const browser = spawn('xdg-open', [url], {stdio:'ignore', detached:true});
      browser.on('error', () => console.error(`Open ${url} in your browser`));
      browser.unref();
    }
    const claude = await startClaude(bin, ['--plugin-dir', mod, ...args], {
      ...process.env,
      CODEMAP_URL: url
    });
    // The terminal sends Ctrl-C to both processes; Claude manages cancellation.
    process.on('SIGINT', () => {});
    process.on('SIGTERM', () => claude.kill('SIGTERM'));
    const [code, signal] = await once(claude, 'exit');
    process.exitCode = code ?? (signal === 'SIGINT' ? 130 : 1);
  } finally {
    await graph.close();
  }
}

await launch(process.argv.slice(2));
