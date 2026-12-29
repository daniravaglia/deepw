const $ = id => document.getElementById(id);
const params = new URLSearchParams(location.search);
const path = params.get('path') || '';
const mode = params.get('mode') === 'omp' ? 'omp' : 'standalone';
const base = location.pathname.slice(0, location.pathname.lastIndexOf('/') + 1);
const python = /\.py[iw]?$/i.test(path);
const keywords = new Set('and as assert async await break case catch class const continue def default del do elif else enum except export extends finally fn for from function global if implements import in interface is lambda let match new nonlocal not of or pass private protected public raise return static struct switch throw try type typeof var while with yield'.split(' '));
const literals = new Set('True False None true false null undefined this self'.split(' '));
const builtins = new Set('bool bytes dict enumerate float int len list map object open print range set str super tuple zip void char double string number boolean'.split(' '));
const file = path.split('/').pop();
const tokenPattern = /("""|'''|["'`]|\/\/|\/\*|#|@\w+(?:\.\w+)*|[a-zA-Z_$]\w*|\b(?:0[xob][\da-f_]+|\d[\d_]*(?:\.\d+)?(?:e[+-]?\d+)?)|[-+*%=<>!&|~^:]+)/gi;

function node(tag, className, text) {
  const item = document.createElement(tag);
  item.className = className;
  if (text != null) item.textContent = text;
  return item;
}

// A lexer per stream keeps multiline strings and comments independent on each side.
function lexer() {
  let closing = '', kind;
  return line => {
    const code = node('code', '');
    let offset = 0;
    while (offset < line.length) {
      let start = offset, end = offset;
      if (!closing) {
        tokenPattern.lastIndex = offset;
        const match = tokenPattern.exec(line);
        if (!match) break;
        start = match.index;
        end = tokenPattern.lastIndex;
        const token = match[0];
        if (token === '#' && python || token === '//' && !python) {
          kind = 'comment';
          end = line.length;
        } else if (token === '/*' && !python || /^["'`]/.test(token)) {
          kind = token === '/*' ? 'comment' : 'string';
          closing = token === '/*' ? '*/' : token;
        } else if (keywords.has(token)) kind = 'keyword';
        else if (literals.has(token) || /^\d/.test(token)) kind = 'number';
        else if (token.startsWith('@')) kind = 'decorator';
        else if (builtins.has(token) || /^[A-Z]/.test(token)) kind = 'type';
        else if (line[end] === '(') kind = 'function';
        else if (/^\W/.test(token)) kind = 'operator';
        else kind = '';
      }
      if (closing) {
        while (end < line.length) {
          if (line.startsWith(closing, end)) {
            end += closing.length;
            closing = '';
            break;
          }
          end += line[end] === '\\' && kind === 'string' ? 2 : 1;
        }
        if (closing.length === 1 && closing !== '`' && end === line.length) closing = '';
      }
      if (start > offset) code.append(line.slice(offset, start));
      const text = line.slice(start, end);
      code.append(kind ? node('span', `token-${kind}`, text) : text);
      offset = end;
    }
    if (offset < line.length) code.append(line.slice(offset));
    return code;
  };
}

const source = $('source'), diff = $('diff');
let split = true, current = -1, changes = [], lines = [], scopes = [];
const scopePattern = /^(\s*)(?:(?:async|export|default|public|private|static)\s+)*(?:def|class|function|interface|struct|fn)\s+([\w$]+)/;
function renderSource(text) {
  lines = text.split(/\r?\n/);
  if (!lines.at(-1)) lines.pop();
  const fragment = document.createDocumentFragment(), highlight = lexer(), stack = [];
  let label = file;
  lines.forEach((line, index) => {
    if (line.trim() && !line.trimStart().startsWith('#')) {
      const match = line.match(scopePattern);
      const indent = line.search(/\S/);
      if (python || match || /^\s*}/.test(line)) {
        while (stack.length && indent <= stack.at(-1).indent) stack.pop();
        if (match) stack.push({indent, name:match[2]});
        label = stack.length ? stack.map(scope => scope.name).join(' › ') : file;
      }
    }
    scopes.push(label);
    const row = node('div', 'code-line');
    row.append(node('span', 'line-number', index + 1), highlight(line));
    fragment.append(row);
  });
  source.replaceChildren(fragment);
  $('sourceMeta').textContent = `${lines.length.toLocaleString()} lines`;
  const updateScope = () => {
    const label = scopes[Math.floor(source.scrollTop / source.firstElementChild.offsetHeight)] || file;
    if ($('scope').textContent !== label) $('scope').textContent = label;
  };
  if (lines.length) {
    source.addEventListener('scroll', updateScope, {passive:true});
    updateScope();
  }
}

function parseEdit(text) {
  const rows = [];
  let before, after, operation, unified = false;
  const input = text.replaceAll('@@\u200b:', '@@:').split(/\r?\n/);
  if (!input.at(-1)) input.pop();
  const numbered = !input.some(line => /^@@ -\d/.test(line)) && input.some(line => /^[+-] *\d+[:|│ ]/.test(line));
  let anchorStart;
  for (const line of input) {
    const command = line.match(/^@@:(open|find|repn?|before|after)\b/);
    if (command) {
      operation = command[1];
      if (operation === 'open' || operation === 'find') {
        rows.push({header:line});
        anchorStart = rows.length;
      } else if (operation === 'before' || operation === 'after') {
        for (let i = anchorStart; i < rows.length; i++) rows[i].sign = ' ';
      }
      continue;
    }
    if (operation && operation !== 'open') {
      const entry = {sign:operation === 'find' ? '-' : '+', text:line.replace(/^\\(?=@@:)/, '')};
      if (operation === 'before') rows.splice(anchorStart++, 0, entry);
      else rows.push(entry);
      continue;
    }
    const hunk = line.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hunk) {
      unified = true;
      before = +hunk[1];
      after = +hunk[2];
      rows.push({header:line});
      continue;
    }
    if (!unified && /^(?:--- |\+\+\+ |Index: |={4,}|diff --git |index )/.test(line)) continue;
    if (line.startsWith('\\ No newline at end of file')) continue;
    const sign = line[0];
    const numberedLine = numbered && line.match(/^[ +\-] *(\d+)(?:[|│:] ?| )(.*)$/);
    if (![' ', '+', '-'].includes(sign) || numbered && !numberedLine && /^\s*[…⋮.]/.test(line)) {
      rows.push({header:line || '…'});
      continue;
    }
    const row = {sign, text:numberedLine ? numberedLine[2] : line.slice(1)};
    if (numberedLine) {
      if (sign !== '-') after = +numberedLine[1];
      if (sign === '-' || before == null) before = +numberedLine[1];
    }
    if (sign !== '+' && before != null) row.before = before++;
    if (sign !== '-' && after != null) row.after = after++;
    rows.push(row);
  }
  return rows;
}

function cell(row, side, highlight) {
  if (!row) return node('div', 'blank');
  const item = node('div', `diff-line ${row.sign === '+' ? 'diff-add' : row.sign === '-' ? 'diff-remove' : ''}`);
  item.append(node('span', 'line-number', row[side]), node('span', 'sign', row.sign), highlight(row.text));
  return item;
}

function mark(rail, fraction, index, kind) {
  const marker = node('button', kind);
  marker.title = `Go to change ${index + 1}`;
  marker.style.top = `${fraction * 100}%`;
  marker.onclick = () => selectChange(index);
  rail.append(marker);
}

function drawMarks() {
  $('diffMarks').replaceChildren();
  $('sourceMarks').replaceChildren();
  const height = diff.scrollHeight;
  changes.forEach(({target, line, kind}, index) => {
    mark($('diffMarks'), target.offsetTop / height, index, kind);
    if (line) mark($('sourceMarks'), (line - 1) / lines.length, index, kind);
  });
}
new ResizeObserver(drawMarks).observe(diff);

function selectChange(index) {
  source.querySelector('.selected')?.classList.remove('selected');
  changes[current]?.target.classList.remove('selected');
  current = index;
  const change = changes[index];
  $('position').textContent = change ? `${index + 1} / ${changes.length}` : `${changes.length} change${changes.length === 1 ? '' : 's'}`;
  if (!change) return;
  change.target.classList.add('selected');
  diff.scrollTop = change.target.offsetTop - diff.clientHeight / 3;
  if (change.line) {
    const row = source.children[change.line - 1];
    row.classList.add('selected');
    source.scrollTop = row.offsetTop - source.clientHeight / 3;
  }
}

function renderEdit(rows, index) {
  const fragment = document.createDocumentFragment();
  changes = [];
  current = -1;
  let left = lexer(), right = lexer(), added = 0, removed = 0;
  function pair(oldRow, newRow) {
    const row = node('div', 'pair');
    if (split || oldRow?.sign === '-') row.append(cell(oldRow, 'before', left));
    if (split || newRow) row.append(cell(newRow, 'after', right));
    fragment.append(row);
    return row;
  }
  for (let i = 0; i < rows.length;) {
    const row = rows[i];
    if (row.header != null) {
      fragment.append(node('div', 'diff-hunk', row.header));
      left = lexer();
      right = lexer();
      i++;
    } else if (row.sign === ' ') {
      pair(row, row);
      i++;
    } else {
      const old = [], fresh = [];
      while (rows[i]?.sign === '-' || rows[i]?.sign === '+') {
        const entry = rows[i++];
        (entry.sign === '-' ? old : fresh).push(entry);
      }
      added += fresh.length;
      removed += old.length;
      let target;
      if (split) {
        for (let j = 0; j < Math.max(old.length, fresh.length); j++) {
          const item = pair(old[j], fresh[j]);
          if (!j) target = item;
        }
      } else {
        const previous = fragment.lastChild;
        for (const entry of old) pair(entry, null);
        for (const entry of fresh) pair(null, entry);
        target = previous ? previous.nextSibling : fragment.firstChild;
      }
      const anchor = fresh[0] ?? rows[i];
      let line = anchor?.after ?? old[0]?.before;
      if (anchor?.text?.trim() && lines[line - 1] !== anchor.text) {
        const match = lines.indexOf(anchor.text);
        if (match >= 0) line = match + 1;
      }
      changes.push({target, line:Math.min(line, lines.length), kind:old.length && fresh.length ? 'changed' : old.length ? 'removed' : 'added'});
    }
  }
  $('diffMeta').replaceChildren(node('span', 'added', `+${added}`), node('span', 'removed', `−${removed}`));
  $('columns').hidden = !split || !changes.length;
  diff.classList.toggle('split', split);
  diff.replaceChildren(fragment);
  diff.scrollTop = 0;
  $('prev').disabled = $('next').disabled = !changes.length;
  drawMarks();
  selectChange(index);
}

function message(text, className = 'empty') {
  return node('p', className, text);
}

async function fetchText(url, signal) {
  const response = await fetch(url, {signal});
  if (!response.ok) throw new Error(response.status === 404 ? 'Source was not captured.' : `HTTP ${response.status}`);
  return response.text();
}

async function loadSource() {
  if (!path) throw new Error('No file path was provided.');
  if (mode === 'omp') return fetchText(`${base}file?${new URLSearchParams({path})}`);
  const id = Number(params.get('id'));
  if (!Number.isInteger(id) || id < 1) throw new Error('No source id was provided.');
  const response = await fetch(`${base}rpc`, {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({jsonrpc:'2.0', id:2, method:'source', params:{id}})});
  const body = await response.json();
  if (!response.ok || body.error) throw new Error(body.error?.message || `HTTP ${response.status}`);
  return body.result?.text || '';
}

async function load() {
  $('path').textContent = path || 'Unknown file';
  $('mode').textContent = mode === 'omp' ? 'Live session' : 'Standalone';
  document.title = `${path || 'Source'} · Codemap inspector`;
  const ids = (params.get('content') || '').split(',').filter(id => /^\d+$/.test(id));
  const showDiff = ids.length && params.get('view') === 'diff';
  document.body.classList.toggle('diff-first', Boolean(showDiff));
  if (showDiff) diff.focus();
  const sourceReady = loadSource().then(renderSource, error => {
    source.replaceChildren(message(error.message, 'error'));
    $('sourceMeta').textContent = 'Unavailable';
  });
  if (!ids.length) {
    document.body.classList.add('source-only');
    $('diffMeta').textContent = 'No captured edits';
    return;
  }
  const history = $('history');
  history.hidden = false;
  for (let i = ids.length; i > 0; i--) {
    history.add(new Option(`Edit ${i}${i === ids.length ? ' · Latest' : ''}`, i));
  }
  const edit = Number(params.get('edit'));
  if (Number.isInteger(edit) && edit >= 1 && edit <= ids.length) history.value = String(edit);
  let rows, request;
  const tools = document.querySelector('.tools');
  history.onchange = async () => {
    const selected = history.value;
    const navigate = showDiff || Boolean(request);
    request?.abort();
    request = new AbortController();
    const {signal} = request;
    tools.hidden = $('columns').hidden = true;
    changes = [];
    diff.replaceChildren();
    drawMarks();
    $('diffMeta').textContent = 'Loading…';
    try {
      const [text] = await Promise.all([fetchText(`${base}content/${ids[selected - 1]}`, signal), sourceReady]);
      if (signal.aborted) return;
      rows = parseEdit(text);
      if (!rows.length) throw new Error('Empty edit');
      renderEdit(rows, -1);
      tools.hidden = !changes.length;
      if (changes.length && navigate) selectChange(0);
    } catch (error) {
      if (signal.aborted) return;
      diff.replaceChildren(message(error.message, 'error'));
      $('diffMeta').textContent = 'Unavailable';
    }
  };
  $('next').onclick = () => selectChange((current + 1) % changes.length);
  $('prev').onclick = () => selectChange(current <= 0 ? changes.length - 1 : current - 1);
  for (const id of ['split', 'inline']) {
    $(id).onclick = () => {
      if (split === (id === 'split')) return;
      split = !split;
      $('split').setAttribute('aria-pressed', split);
      $('inline').setAttribute('aria-pressed', !split);
      renderEdit(rows, current);
    };
  }
  history.onchange();
}

load().catch(error => {
  $('source').replaceChildren(message(error.message, 'error'));
  $('diff').replaceChildren(message(error.message, 'error'));
  $('sourceMeta').textContent = 'Unavailable';
  $('diffMeta').textContent = 'Unavailable';
});
