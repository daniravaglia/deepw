import {spawn} from 'node:child_process';
import {createInterface} from 'node:readline';
import {open, realpath, stat} from 'node:fs/promises';
import {constants} from 'node:fs';
import {join} from 'node:path';
import {engine} from './architecture.js';

// inotify reports activity, not the originating PID. Share one observer for
// overlapping commands and only accept regular files still inside the root.
export class ShellActivity {
  ids = new Set();
  seen = new Set();
  accesses = new Set();
  changes = new Map();
  queue = Promise.resolve();

  constructor(graph, root) {
    this.graph = graph;
    this.root = root;
    const child = this.child = spawn(engine, ['watch', root], {stdio:['pipe', 'pipe', 'inherit']});
    let ready;
    this.ready = new Promise(resolve => { ready = resolve; });
    child.stdin.on('error', () => {});
    child.on('error', error => graph.warn(`Shell tracking: ${error.message}`));
    const lines = createInterface({input:child.stdout});
    lines.on('line', line => {
      const [action, path] = JSON.parse(line);
      if (action === 'ready') return ready();
      if (action === 'access') {
        if (this.seen.has(path)) return;
        this.accesses.add(path);
      } else {
        this.accesses.delete(path);
        const previous = this.changes.get(path);
        if (action === 'delete' && previous === 'create') this.changes.delete(path);
        else if (previous !== 'create') this.changes.set(path, previous === 'delete' && action !== 'delete' ? 'write' : action);
      }
      this.seen.add(path);
      this.timer ??= setTimeout(() => this.flush(), 100);
    });
    this.done = new Promise(resolve => child.once('close', code => {
      if (code) graph.warn(`Shell tracking stopped (exit ${code})`);
      ready();
      this.flush();
      resolve(this.queue);
    }));
  }

  flush() {
    clearTimeout(this.timer);
    this.timer = undefined;
    const {accesses, changes} = this;
    if (!accesses.size && !changes.size) return;
    this.accesses = new Set();
    this.changes = new Map();
    const id = `mod-${this.ids.values().next().value}`;
    this.queue = this.queue.then(async () => {
      const paths = [];
      for (const path of accesses) {
        const file = join(this.root, path);
        if (await realpath(file).catch(() => null) === file && (await stat(file).catch(() => null))?.isFile()) paths.push(path);
      }
      if (paths.length) this.graph.record({type:'references', tool:'Bash', agent:'claude', id, paths, time:Date.now()});
      for (const [path, action] of changes) {
        try { await this.change(id, path, action); }
        catch (error) { this.graph.warn(`Shell change: ${error.message}`); }
      }
    });
  }

  async change(id, path, action) {
    const file = join(this.root, path);
    const kind = action === 'delete' ? 'deleted' : action === 'create' ? 'created' : 'modified';
    let after = null;
    if (kind !== 'deleted') {
      if (await realpath(file).catch(() => null) !== file) return;
      const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await handle.stat();
        if (!info.isFile() || info.size > 2 ** 20) return;
        after = await handle.readFile('utf8');
        if (after.includes('\0')) return;
      } finally { await handle.close(); }
    }
    const previous = this.graph.history.findLast(event => event.path === path && event.type === 'unit' && event.contentId != null);
    const before = kind === 'created' ? null : previous ? await this.graph.content(previous.contentId) : undefined;
    if (before !== undefined && before === after) return;
    this.graph.record({type:'change', agent:'claude', id, path, kind, before, after, time:Date.now()});
  }

  stop() {
    this.child.stdin.end();
    return this.done;
  }
}
