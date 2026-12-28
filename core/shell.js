import {spawn} from 'node:child_process';
import {lstat, readFile, readdir, stat} from 'node:fs/promises';
import {join} from 'node:path';

const skipped = new Set(['node_modules', '__pycache__', 'venv', 'build', 'dist', 'site-packages', 'target']);
const MAX_SIZE = 2 ** 20;

async function source(path) {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.size > MAX_SIZE) return;
    const text = await readFile(path, 'utf8');
    return text.includes('\0') ? undefined : text;
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return null;
  }
}

// A shell call has no tool input to inspect, so take a bounded project snapshot
// before it runs. Reads still get fresh events even when no snapshot is needed.
async function snapshot(root) {
  const files = new Map();
  let bytes = 0;
  let complete = true;
  async function walk(dir) {
    if (!complete) return;
    for (const entry of await readdir(dir, {withFileTypes:true})) {
      if (skipped.has(entry.name) || entry.name.startsWith('.')) continue;
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else {
        const text = await source(path);
        files.set(path, text);
        if (text !== undefined) bytes += text.length;
        if (bytes > 32 * MAX_SIZE) {
          complete = false;
          files.clear();
          return;
        }
      }
      if (!complete) return;
    }
  }
  await walk(root);
  return {files, complete};
}

export async function startShell(root, cwd, executable, projectPath) {
  const captured = await snapshot(root);
  const before = captured.files;
  const child = spawn(executable, [], {cwd:root, stdio:['pipe', 'pipe', 'inherit']});
  const changes = new Map();
  let buffer = '';
  let queue = Promise.resolve();
  let markReady;
  const ready = new Promise(resolve => { markReady = resolve; });
  child.stdout.setEncoding('utf8');
  child.stdout.on('data', chunk => {
    buffer += chunk;
    let end;
    while ((end = buffer.indexOf('\0')) >= 0) {
      const record = buffer.slice(0, end);
      buffer = buffer.slice(end + 1);
      const kind = record[0];
      const name = record.slice(1);
      if (record === 'S') {
        markReady();
        continue;
      }
      if (!name) continue;
      const file = join(root, name);
      queue = queue.then(async () => {
        const path = await projectPath(root, cwd, file);
        if (!path) return;
        if (kind === 'R') {
          // Coalesce repeated reads in one shell invocation.
          if (!changes.has(path)) changes.set(path, {type:'read', path});
        } else {
          changes.delete(path);
          changes.set(path, {type:kind === 'C' ? 'created' : kind === 'D' ? 'deleted' : 'modified', path});
        }
      });
    }
  });
  const exit = new Promise((resolveExit, reject) => {
    child.once('error', reject);
    child.once('exit', code => code ? reject(new Error(`File observer exited with ${code}`)) : resolveExit());
  });
  await Promise.race([ready, exit.then(() => {
    throw new Error('File observer stopped before becoming ready');
  })]);
  return {
    async finish() {
      child.stdin.end();
      await exit;
      await queue;
      const events = [];
      for (const change of changes.values()) {
        const path = join(root, change.path);
        if (change.type === 'read') {
          try {
            if ((await stat(path)).isFile()) events.push({type:'read', path:change.path});
          } catch { /* deleted during the command */ }
          continue;
        }
        const old = captured.complete ? before.get(path) : undefined;
        const existed = captured.complete && before.has(path);
        let after;
        if (change.type === 'deleted') after = null;
        else after = await source(path);
        if (captured.complete && after === undefined && change.type !== 'deleted') continue;
        if (captured.complete && old === after && change.type === 'modified') continue;
        events.push({type:'change', path:change.path,
          before:captured.complete ? existed ? old : null : undefined, after,
          kind:change.type === 'deleted' ? 'deleted' : !captured.complete || existed ? 'modified' : 'created'});
      }
      changes.clear();
      before.clear();
      return events;
    },
    async cancel() {
      child.stdin.end();
      await exit;
      await queue;
      changes.clear();
      before.clear();
    }
  };
}
