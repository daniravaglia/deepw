import { relative, resolve, sep } from 'node:path';
import { readFileSync, statSync } from 'node:fs';
import { Worker } from 'node:worker_threads';
import { readContent } from './journal.js';
import { serve } from './server.js';

// Only the pre-overwrite snapshot is synchronous: execution_start is an
// observation, not a barrier, so an async read can see the new file instead.
// null means absent; undefined means a snapshot is unavailable.
function snapshot(file) {
  try {
    const stat = statSync(file);
    if (!stat.isFile() || stat.size > 2 ** 20) return;
    const text = readFileSync(file, 'utf8');
    if (!text.includes('\0')) return text;
  } catch (error) {
    if (error.code === 'ENOENT') return null;
  }
}

function paths(input) {
  if (input.path) return [input.path];
  const patch = typeof input === 'string' ? input : input.input ?? input.patch;
  if (typeof patch !== 'string') return [];
  return Array.from(patch.matchAll(/^(?:@@\u200b?:open |\*\*\* (?:Update|Delete|Add) File: )(.+)$|^\[(.+?)(?:#[\w-]+)?\]$/gm), m => m[1] ?? m[2]);
}

export class Graph {
  history = [];
  listeners = new Set();
  revision = 0;
  running = new Map();
  activity() {
    return {running:[...this.running.values()], last:this.lastTool};
  }
  pending = new Map();
  reading = new Map();
  contents = [];
  mapStatus = 'Indexing project…';
  constructor(root, log, warn = console.warn) {
    this.root = root;
    this.log = log;
    this.warn = warn;
  }
  ensureWorker() {
    if (this.worker || this.failed) return;
    const worker = new Worker(new URL('./worker.js', import.meta.url), {
      workerData:{root:this.root, log:this.log}
    });
    this.worker = worker;
    let ready;
    this.ready = new Promise(resolve => { ready = resolve; });
    this.finished = new Promise(resolve => {
      worker.on('message', ({batch, warning, closed, mapStatus, ready:initialized}) => {
        if (initialized) return ready();
        if (mapStatus !== undefined) {
          this.mapStatus = mapStatus;
          this.notify();
          return;
        }
        if (closed) return resolve();
        if (warning) return this.warn(warning);
        for (const {metadata, content} of batch) {
          if (content !== undefined) {
            metadata.contentId = this.contents.length;
            this.contents.push(content);
          }
          this.history.push(metadata);
        }
        this.notify();
      });
      worker.on('error', error => {
        this.failed = true;
        this.mapStatus = `Graph worker failed: ${error.message}`;
        this.notify();
        this.warn(`Graph worker failed: ${error.message}`);
        resolve();
      });
      worker.on('exit', resolve);
    });
    this.finished.then(ready);
    worker.unref();
  }
  record(event) {
    this.ensureWorker();
    if (!this.failed) this.worker.postMessage(event);
  }
  content(id) {
    return readContent(this.log, this.contents[id]);
  }
  path(cwd, name) {
    if (!name || typeof name !== 'string' || name.includes('://')) return;
    const absolute = resolve(cwd, name);
    const path = relative(this.root, absolute);
    return path === '..' || path.startsWith('..' + sep) ? absolute : path;
  }
  active() { return {type:'active', paths:[...new Set(Array.from(this.pending.values()).flatMap(p => p.paths))]}; }
  readers() { return {type:'reading', items:[...this.reading.values()]}; }
  readTarget(cwd, input, details = {}) {
    const request = input?.path;
    if (!request || details.isDirectory || details.kind === 'url' || /^(?!file:)\w+:\/\//.test(request)) return;
    const name = request.replace(/^file:\/\//, '');
    const file = name.replace(/:(?:raw:)?L?-?\d[\dL.,:+-]*(?:raw)?$|:raw$/, '');
    const path = this.path(cwd, details.resolvedPath ?? file);
    if (path) return {path, selector:name.slice(file.length + 1)};
  }
  notify() {
    this.revision++;
    if (!this.listeners.size || this.scheduled) return;
    this.scheduled = true;
    queueMicrotask(() => {
      this.scheduled = false;
      for (const send of this.listeners) send();
    });
  }
  start(id, cwd, tool, input, displayName = tool) {
    this.running.set(id, displayName);
    this.notify();
    if (tool === 'read') {
      const target = this.readTarget(cwd, input);
      if (target) {
        this.reading.set(id, {id, ...target});
        this.notify();
      }
      return;
    }
    if (!['write','edit','apply_patch'].includes(tool) || !input) return;
    const names = paths(input).map(name => this.path(cwd, name)).filter(Boolean);
    if (!names.length) return;
    const before = tool === 'write' ? snapshot(resolve(this.root, names[0])) : undefined;
    this.pending.set(id, { paths:names, before });
    this.notify();
  }
  end(id) {
    if (this.running.has(id)) {
      this.lastTool = {id, name:this.running.get(id), time:Date.now()};
      this.running.delete(id);
      this.notify();
    }
    if (this.pending.delete(id)) this.notify();
    if (this.reading.delete(id)) this.notify();
  }
  result(id, cwd, agent, event, time = Date.now(), card = false) {
    const {toolName, input = {}, details:d = {}, isError} = event;
    const pending = this.pending.get(id);
    this.end(id);
    if (toolName === 'read' && !isError) {
      const target = this.readTarget(cwd, input, d ?? {});
      if (target) {
        const text = event.content.filter(block => block.type === 'text').map(block => block.text).join('\n');
        this.record({type:'read', id, ...target, agent, time, text, summary:!!d?.summary});
      }
      return;
    }
    if (!d || d.touchesNoFiles) return;
    if (toolName === 'bash' || toolName === 'eval') {
      for (const change of d.changes ?? []) this.result(null, cwd, agent, {toolName:change.tool, input:change.args, details:change.inner}, time, true);
      return;
    }
    const record = (path, kind, before, after, diff) => {
      if (!path || (typeof before === 'string' && before === after && kind === 'modified')) return;
      this.record({type:'change', path, kind, agent, time, diff, edges:[], before:diff ? undefined : before, after});
    };
    if (toolName === 'write' && !isError) {
      const path = this.path(cwd, d.resolvedPath ?? input.path);
      const before = card ? null : pending?.paths[0] === path ? pending?.before : undefined;
      record(path, before === null ? 'created' : 'modified', before, input.content);
    } else if (toolName === 'edit' || toolName === 'apply_patch') {
      for (const file of d.perFileResults?.length ? d.perFileResults : [d]) {
        if ((file.isError ?? (file === d && isError)) && !file.rejected && !file.diff) continue;
        const path = this.path(cwd, file.move ?? file.path ?? input.path);
        const source = this.path(cwd, file.sourcePath ?? (file.move && input.path));
        if (source && source !== path) record(source, 'deleted', file.oldText, null, `Moved to ${path ?? 'outside project'}`);
        const kind = file.op === 'delete' ? 'deleted' : file.op === 'create' || source && source !== path ? 'created' : 'modified';
        record(path, kind, kind === 'created' ? null : file.oldText, kind === 'deleted' ? null : file.newText, file.diff || (source ? `Moved from ${source}` : undefined));
      }
    } else if (toolName === 'ast_edit' && d.applied) {
      for (const name of d.files ?? []) {
        const path = this.path(d.cwd ?? cwd, name);
        record(path, 'modified', undefined, undefined);
      }
    }
  }
  async open(project) {
    this.ensureWorker();
    if (project) this.record({type:'project', project:resolve(this.root, project)});
    this.server ??= serve(this);
    return (await this.server).url;
  }
  async close() {
    this.listeners.clear();
    if (this.server) await (await this.server).close();
    if (this.worker && !this.failed) {
      this.worker.ref();
      this.worker.postMessage({type:'close'});
    }
    if (this.worker) {
      await this.finished;
      await this.worker.terminate();
    }
  }
}
