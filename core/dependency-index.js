import { readFile, stat } from 'node:fs/promises';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { resolveDependencies, supportsDependencies } from './deps.js';

async function snapshot(file) {
  try {
    const info = await stat(file);
    if (!info.isFile() || info.size > 2 ** 20) return;
    const text = await readFile(file, 'utf8');
    if (!text.includes('\0')) return text;
  } catch (error) {
    if (!['ENOENT', 'ENOTDIR', 'EACCES', 'ELOOP'].includes(error.code)) throw error;
  }
}

function sameEdges(a, b) {
  return a.length === b.length && a.every(({target, line, kind}, i) =>
    target === b[i].target && line === b[i].line && kind === b[i].kind);
}

export class DependencyIndex {
  #sources = new Map();
  #files = new Map();       // candidate path -> source -> depends on contents, not just existence
  #directories = new Map(); // package directory -> source -> matching symbol providers
  #missing = new Map();     // skipped directory -> source -> true
  #resolutions = 0;

  constructor(root) {
    this.root = resolve(root);
  }

  get resolutions() { return this.#resolutions; }

  #remove(path) {
    const previous = this.#sources.get(path);
    if (!previous) return;
    for (const [index, key] of previous.subscriptions) {
      const users = index.get(key);
      users.delete(path);
      if (!users.size) index.delete(key);
    }
    this.#sources.delete(path);
  }

  async #resolve(path, text, restored) {
    const external = isAbsolute(path);
    const root = external ? dirname(path) : this.root;
    const subscriptions = [];
    const subscribe = (index, key, value) => {
      let users = index.get(key);
      if (!users) index.set(key, users = new Map());
      if (!users.has(path)) subscriptions.push([index, key]);
      if (!users.get(path)) users.set(path, value);
    };
    const watch = {
      file: file => subscribe(this.#files, file, false),
      content: file => subscribe(this.#files, file, true),
      directory: (dir, pattern) => subscribe(this.#directories, dir, pattern),
      missing: dir => subscribe(this.#missing, resolve(dir), true),
    };
    const previous = this.#sources.get(path)?.edges;
    this.#remove(path);
    const record = {subscriptions, edges: restored ?? previous ?? []};
    this.#sources.set(path, record);
    // Disk may already include a pending change when restoring a saved graph.
    if (restored) for (const edge of restored) watch.file(resolve(root, edge.target));
    let edges = [];
    if (text) {
      this.#resolutions++;
      edges = await resolveDependencies(root, external ? basename(path) : path, text, watch);
      if (external) for (const edge of edges) {
        edge.source = path;
        edge.target = resolve(root, edge.target);
      }
    }
    if (!subscriptions.length) this.#sources.delete(path);
    if (restored || sameEdges(record.edges, edges)) return;
    record.edges = edges;
    return {type:'edges', path, edges};
  }

  async restore(files) {
    for (const [path, edges] of files) {
      if (supportsDependencies(path)) await this.#resolve(path, await snapshot(resolve(this.root, path)), edges);
    }
  }

  async change(path, kind, text) {
    const file = resolve(this.root, path);
    const affected = new Set();
    for (const [source, content] of this.#files.get(file) ?? []) {
      if (content || kind !== 'modified') affected.add(source);
    }
    const dir = dirname(file);
    const name = basename(file);
    for (const [source, pattern] of this.#directories.get(dir) ?? []) {
      if (pattern.test(name)) affected.add(source);
    }
    if (kind === 'created') {
      for (let base = dir; ; base = dirname(base)) {
        for (const source of this.#missing.get(base)?.keys() ?? []) affected.add(source);
        if (base === dirname(base)) break;
      }
    }
    // The change event itself clears this file's outgoing edges.
    affected.delete(path);
    this.#remove(path);
    const events = [];
    if (kind !== 'deleted' && supportsDependencies(path)) {
      const event = await this.#resolve(path, text ?? await snapshot(file));
      if (event) events.push(event);
    }
    for (const source of affected) {
      const content = await snapshot(resolve(this.root, source));
      if (content === undefined) continue;
      const event = await this.#resolve(source, content);
      if (event) events.push(event);
    }
    return events;
  }
}
