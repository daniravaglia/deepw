import { createServer } from 'node:http';
import { readFile, realpath, stat } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { broadRoot, engine } from './architecture.js';
import { ShellActivity } from './shell.js';

async function projectPath(root, name) {
  if (typeof name !== 'string' || !name || name.includes('\0') || name.includes('://')) return;
  const file = resolve(root, name);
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

async function jsonBody(req) {
  let body = '';
  for await (const chunk of req) {
    body += chunk;
    if (body.length > 3 * 1024 * 1024) {
      const error = new Error('Request too large');
      error.status = 413;
      throw error;
    }
  }
  return JSON.parse(body);
}

function validId(id) {
  return typeof id === 'string' && id.length > 0 && id.length <= 128;
}

function validText(text) {
  return text === null || text === undefined ||
    (typeof text === 'string' && text.length <= 1024 * 1024 && !text.includes('\0'));
}

export async function serve(graph) {
  const base = `/${randomUUID()}/`;
  const assets = new Map([['atlas.html','text/html'],['atlas.css','text/css'],['atlas.js','text/javascript'],['spatial.js','text/javascript'],['source.html','text/html'],['source.js','text/javascript'],['source.css','text/css']]);
  const web = process.env.CODEMAP_WEB || join(dirname(engine), 'web');
  const realRoot = await realpath(graph.root);
  let shell;
  const server = createServer(async (req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    if (req.headers.host !== host || (req.headers.origin && req.headers.origin !== `http://${host}`)) return res.writeHead(403).end();
    const [path, query] = req.url.split('?');
    if (req.method === 'POST' && path === base + 'events') {
      if (req.headers['content-type']?.split(';')[0] !== 'application/json') return res.writeHead(415).end();
      try {
        const input = await jsonBody(req);
        if (!input || typeof input.action !== 'string' || !validId(input.id)) return res.writeHead(400).end();
        if (input.action === 'end') {
          if (shell?.ids.has(input.id)) {
            if (shell.ids.size === 1) {
              const finished = shell;
              shell = undefined;
              await finished.stop();
            } else shell.ids.delete(input.id);
          }
          graph.end(input.id);
          return res.writeHead(204).end();
        }
        if (input.action === 'start') {
          if (typeof input.tool !== 'string' || !input.tool || input.tool.length > 256) return res.writeHead(400).end();
          const name = input.path && await projectPath(realRoot, input.path);
          if (input.path && !name) return res.writeHead(403).end();
          const kind = !name ? 'tool' : input.tool === 'Read' ? 'read' : 'write';
          graph.start(input.id, graph.root, kind, name ? {path:name} : undefined, input.tool);
          if (input.tool === 'Bash' && !broadRoot(realRoot)) {
            shell ??= new ShellActivity(graph, realRoot);
            shell.ids.add(input.id);
            await shell.ready;
          }
          return res.writeHead(204).end();
        }
        if (input.action === 'references') {
          const tool = graph.running.get(input.id);
          if (!tool || !Array.isArray(input.paths) || input.paths.length > 256) return res.writeHead(400).end();
          const names = await Promise.all(input.paths.map(async path => {
            const name = await projectPath(realRoot, path).catch(() => undefined);
            if (name && (await stat(join(realRoot, name)).catch(() => null))?.isFile()) return name;
          }));
          const paths = [...new Set(names.filter(Boolean))];
          if (paths.length) graph.record({type:'references', id:`mod-${input.id}`, tool, paths, time:Date.now(), agent:'claude'});
          return res.writeHead(204).end();
        }
        const name = await projectPath(realRoot, input.path ?? input.event?.path);
        if (!name) return res.writeHead(403).end();
        if (input.action !== 'record' || !input.event || typeof input.event !== 'object') return res.writeHead(400).end();
        const event = input.event;
        if (event.type === 'read') {
          graph.record({type:'read', id:`mod-${input.id}`, path:name, time:Date.now(), agent:'claude'});
          return res.writeHead(204).end();
        }
        if (event.type !== 'change' || !['created', 'modified', 'deleted'].includes(event.kind) ||
            !validText(event.before) || !validText(event.after)) return res.writeHead(400).end();
        graph.record({type:'change', id:`mod-${input.id}`, path:name, kind:event.kind,
          before:event.before, after:event.kind === 'deleted' ? null : event.after,
          time:Date.now(), agent:'claude'});
        return res.writeHead(204).end();
      } catch (error) {
        return res.writeHead(error.status ?? 400).end();
      }
    }
    if (req.method !== 'GET') return res.writeHead(403).end();
    if (path.startsWith(base + 'content/')) {
      const id = path.slice(base.length + 'content/'.length);
      if (!/^\d+$/.test(id)) return res.writeHead(404).end();
      graph.content(Number(id)).then(text => {
        if (text === undefined) return res.writeHead(404).end();
        res.writeHead(200, {'Content-Type':'text/plain; charset=utf-8', 'X-Content-Type-Options':'nosniff'}).end(text);
      }, () => res.writeHead(500).end());
      return;
    }
    const asset = path === base ? 'atlas.html' : path.slice(base.length);
    if (path.startsWith(base) && assets.has(asset)) {
      readFile(join(web, asset)).then(body => {
        res.writeHead(200, {'Content-Type':assets.get(asset) + '; charset=utf-8'}).end(body);
      }, () => res.writeHead(404).end());
      return;
    }
    if (path === base + 'file') {
      const name = new URLSearchParams(query).get('path') || '';
      const file = resolve(graph.root, name);
      realpath(file).then(async resolved => {
        const rel = relative(graph.root, resolved);
        if (rel === '..' || rel.startsWith('..' + sep) || isAbsolute(rel)) return res.writeHead(403).end();
        shell?.seen.add(rel);
        const body = await readFile(resolved);
        res.writeHead(200, {'Content-Type':'text/plain; charset=utf-8', 'X-Content-Type-Options':'nosniff'}).end(body);
      }).catch(() => res.writeHead(404).end());
      return;
    }
    switch (path) {
      case base + 'events': {
        const params = new URLSearchParams(query);
        const offset = Number(params.get('offset'));
        if (!Number.isSafeInteger(offset) || offset < 0 || offset > graph.history.length) return res.writeHead(400).end();
        // Complete each response instead of depending on indefinite stream flushing.
        const cleanup = () => {
          clearTimeout(timer);
          graph.listeners.delete(send);
        };
        let timer;
        const send = () => {
          cleanup();
          const end = Math.min(offset + 100, graph.history.length);
          res.writeHead(200, {'Content-Type':'application/json'});
          res.end(JSON.stringify({
            events:graph.history.slice(offset, end), revision:graph.revision,
            more:end < graph.history.length, active:graph.active(), reading:graph.readers(),
            activity:graph.activity(), mapStatus:graph.mapStatus, root:graph.root
          }));
        };
        if (offset !== graph.history.length || params.get('revision') !== String(graph.revision)) send();
        else {
          timer = setTimeout(send, 5000);
          graph.listeners.add(send);
          res.on('close', cleanup);
        }
        break;
      }
      default: res.writeHead(404).end();
    }
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const host = `127.0.0.1:${server.address().port}`;
  server.unref();
  return { url: `http://${host}${base}`, async close() {
    server.close();
    server.closeAllConnections();
    await shell?.stop();
  } };
}
