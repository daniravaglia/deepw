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

// Only send candidate paths, never commands, search patterns or tool output.
function references(e, data, cwd) {
  const paths = new Set();
  const add = name => {
    const path = normalize(name, cwd);
    if (path && paths.size < 256) paths.add(path);
  };
  if (e.tool === 'Grep' || e.tool === 'Glob') {
    for (const name of data?.filenames ?? []) add(name);
    if (data?.mode === 'content' || data?.mode === 'count') {
      for (const line of data.content?.split('\n') ?? []) {
        const match = data.mode === 'count' ? /^(.+):\d+$/.exec(line) : /^(.+?)(?::\d+:|-\d+-|:)/.exec(line);
        if (match) add(match[1]);
        if (paths.size >= 256) break;
      }
      if (data.content && e.path) add(e.path);
    }
  } else {
    for (const item of [e, data, data?.file]) {
      add(item?.file_path);
      add(item?.filePath);
      add(item?.path);
      add(item?.notebook_path);
      if (Array.isArray(item?.filenames)) for (const name of item.filenames) add(name);
      if (Array.isArray(item?.files)) for (const file of item.files) add(file?.path ?? file?.filePath ?? file);
    }
  }
  return [...paths];
}

export function register(on) {
  on('tool.call', async ($, e, next) => {
    const {tool, tool_use_id:id} = e;
    const endpoint = await $.env.get('CODEMAP_URL').catch(() => undefined);
    if (!endpoint || !id || !tool) return next(e);
    const cwd = await $.session.cwd().catch(() => undefined);
    let file;
    if (cwd && ['Read', 'Edit', 'Write', 'NotebookEdit'].includes(tool)) {
      const root = await $.session.root().catch(() => undefined);
      if (root) file = await placed($, root, cwd, e.file_path ?? e.notebook_path);
    }
    await post($, endpoint, {action:'start', id, tool, path:file}).catch(() => {});
    const before = file && tool !== 'Read' ? await snapshot($, file) : undefined;
    let result;
    try {
      result = await next(e);
      if (result && !result.isError && result.deny === undefined) {
        try {
          if (!file) {
            const paths = cwd && tool !== 'Bash' ? references(e, result.result, cwd) : [];
            if (paths.length) await post($, endpoint, {action:'references', id, paths});
          } else if (tool === 'Read') {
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
