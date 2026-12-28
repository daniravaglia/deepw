const MAX_TEXT = 1024 * 1024;

function normalize(path, cwd) {
  if (typeof path !== 'string' || !path || path.includes('\0')) return;
  const absolute = path.startsWith('/') ? path : `${cwd}/${path}`;
  const parts = [];
  for (const part of absolute.split('/')) {
    if (!part || part === '.') continue;
    if (part === '..') {
      if (!parts.length) return;
      parts.pop();
    } else parts.push(part);
  }
  return `/${parts.join('/')}`;
}

function inside(root, path) {
  return path === root || path.startsWith(root === '/' ? '/' : `${root}/`);
}

// Resolve the nearest existing parent for new files. A refused stat is not
// treated as a missing file; it disables visualization for this call.
async function placed($, root, cwd, path) {
  const file = normalize(path, cwd);
  if (!file) return;
  const rootInfo = await $.fs.stat(root, {resolve:true}).catch(() => undefined);
  if (!rootInfo?.realPath) return;
  const realRoot = rootInfo.realPath;
  let candidate = file;
  for (;;) {
    const info = await $.fs.stat(candidate, {resolve:true}).catch(error => {
      if (/\bENOENT\b/.test(String(error?.message))) return undefined;
      return null;
    });
    if (info === null) return;
    if (info) {
      if (!info.realPath || !inside(realRoot, info.realPath)) return;
      return file;
    }
    const cut = candidate.lastIndexOf('/');
    if (cut <= 0) return;
    const name = candidate.slice(cut + 1);
    if (!name || name === '.' || name === '..') return;
    candidate = candidate.slice(0, cut) || '/';
  }
}

async function snapshot($, file) {
  try {
    const text = await $.fs.read(file);
    if (text.length > MAX_TEXT || text.includes('\0')) return undefined;
    return text;
  } catch (error) {
    if (/\bENOENT\b/.test(String(error?.message))) return null;
    return undefined;
  }
}

async function post($, endpoint, payload) {
  const response = await $.http.fetch(`${endpoint}events`, {
    method: 'POST',
    headers: {'content-type': 'application/json'},
    body: JSON.stringify(payload),
    timeoutMs: 3000
  });
  if (!response.ok) throw new Error(`Codemap returned ${response.status}`);
}

async function prepare($, e) {
  const endpoint = await $.env.get('CODEMAP_URL');
  if (!endpoint) return;
  const [root, cwd] = await Promise.all([$.session.root(), $.session.cwd()]);
  const path = e.file_path ?? e.notebook_path;
  const file = await placed($, root, cwd, path);
  if (!file || typeof e.tool_use_id !== 'string') return;
  return {endpoint, file, id: e.tool_use_id, tool: e.tool};
}

export function register(on) {
  on('tool.call', {tool: ['Read', 'Edit', 'Write', 'NotebookEdit']}, async ($, e, next) => {
    let session;
    try {
      session = await prepare($, e);
    } catch {
      return next(e);
    }
    if (!session) return next(e);
    const {endpoint, file, id, tool} = session;
    const activity = {action: 'start', id, path: file, tool: tool === 'Read' ? 'read' : 'write'};
    await post($, endpoint, activity).catch(() => {});
    const before = tool === 'Read' ? undefined : await snapshot($, file);
    let result;
    try {
      result = await next(e);
      if (result && !result.isError && result.deny === undefined) {
        try {
          if (tool === 'Read') {
            await post($, endpoint, {action: 'record', id, event: {type: 'read', path: file}});
          } else {
            const after = await snapshot($, file);
            if (before !== undefined && after !== undefined && before !== after) {
              const kind = after === null ? 'deleted' : before === null ? 'created' : 'modified';
              await post($, endpoint, {action: 'record', id, event: {
                type: 'change', path: file, kind, before, after
              }});
            }
          }
        } catch {}
      }
    } finally {
      await post($, endpoint, {action: 'end', id}).catch(() => {});
    }
    return result;
  }).catch(($, e, next) => next(e));
}
