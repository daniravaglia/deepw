import { createServer } from 'node:http';
import { readFile, realpath } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { engine } from './architecture.js';

export async function serve(graph) {
  const base = `/${randomUUID()}/`;
  const assets = new Map([['atlas.html','text/html'],['atlas.css','text/css'],['atlas.js','text/javascript'],['spatial.js','text/javascript'],['source.html','text/html'],['source.js','text/javascript'],['source.css','text/css']]);
  const web = process.env.CODEMAP_WEB || join(dirname(engine), 'web');
  const server = createServer((req, res) => {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Content-Security-Policy', "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'");
    if (req.method !== 'GET' || req.headers.host !== host || (req.headers.origin && req.headers.origin !== `http://${host}`)) return res.writeHead(403).end();
    const [path, query] = req.url.split('?');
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
  return { url: `http://${host}${base}`, close() { server.close(); server.closeAllConnections(); } };
}
