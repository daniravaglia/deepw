
const $ = id => document.getElementById(id);
const esc = value => String(value ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;');
const edgeKey = edge => `${edge.from || ''}|${edge.to || ''}|${edge.kind || ''}`;
const symbolName = symbol => String(symbol?.name || symbol?.qualified || symbol || '').split('.').at(-1);
const noisePath = path => {
  const parts = path.toLowerCase().split('/'), base = parts.at(-1);
  return parts.some(part => ['test', 'tests', 'eval', 'evals', 'evaluation'].includes(part)) ||
    /^test_.+\.py$/.test(base) || /_tests?\.py$/.test(base) || base === 'conftest.py';
};

class Atlas {
  constructor(SpatialMap) {
    const path = location.pathname;
    this.omp = /\/[0-9a-f]{8}-[0-9a-f-]{27,}\/$/i.test(path);
    this.base = this.omp ? path : '/';
    this.edits = new Map();
    this.editHistory = [];
    $('toggleEdits').hidden = !this.omp;
    this.offset = 0;
    this.revision = -1;
    this.displayFiles = new Map();
    this.displayBaseline = null;
    this.selected = null;
    this.selectedEdge = null;
    this.layers = new Set(['created', 'modified', 'deleted', 'read', 'references', 'active', 'impact', 'added']);
    this.compare = true;
    this.hideNoise = true;
    this.pathFilter = '';
    this.active = new Set();
    this.reading = new Set();
    this.recent = new Map();
    this.mapStatus = 'Indexing the project…';
    this.root = '';
    this.map = new SpatialMap($('map'), (path, symbol, edge) => this.select(path, symbol, edge), level => this.setZoom(level));
    this.map.onManual = () => this.follow(false);
    this.map.loadPreview = path => this.preview(path);
    $('follow').hidden = $('layers').hidden = $('activity').hidden = !this.omp;
    this.follow(this.omp);
    this.panel(false);
    this.bind();
    this.load();
  }

  async preview(path) {
    const file = this.displayFiles.get(path);
    if (!file || file.deleted) return '';
    if (this.omp) {
      const id = this.edits.get(path)?.at(-1);
      const text = async url => {
        const response = await fetch(this.base + url);
        return response.ok ? response.text() : '';
      };
      const [source, patch] = await Promise.all([
        text(`file?${new URLSearchParams({path})}`),
        id == null ? '' : text(`content/${id}`)
      ]);
      if (!patch) return source;
      const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)/m.exec(patch);
      if (!hunk) return source;
      const excerpt = [];
      for (const line of patch.slice(patch.indexOf('\n', hunk.index) + 1).split('\n', 9)) {
        if (line.startsWith('@@')) break;
        if (/^[ +\-]/.test(line)) excerpt.push(line);
      }
      return excerpt.join('\n') || source;
    }
    const response = await fetch('/rpc', {method:'POST', headers:{'Content-Type':'application/json'},
      body:JSON.stringify({jsonrpc:'2.0', id:2, method:'source', params:{id:file.id}})});
    return (await response.json()).result?.text || '';
  }

  follow(enabled) {
    this.map.following = enabled;
    if (enabled && this.map.focusMode) {
      this.map.focusMode = false;
      $('focus').setAttribute('aria-pressed', 'false');
      this.map.schedule();
    }
    $('follow').setAttribute('aria-pressed', String(enabled));
    if (enabled && this.visiblePaths) {
      this.pathFilter = $('pathFilter').value = '';
      this.render();
    }
    if (!enabled) {
      this.map.tracked = null;
      this.map.schedule();
    }
  }

  panel(open) {
    if (open) this.editPanel(false);
    $('details').hidden = !open;
    $('togglePanel').setAttribute('aria-expanded', String(open));
  }

  editPanel(open) {
    if (open) this.panel(false);
    $('editPanel').hidden = !open;
    $('toggleEdits').setAttribute('aria-expanded', String(open));
    if (open) this.renderEdits();
  }

  renderEdits(reset = false) {
    const list = $('editList');
    const filter = $('editFilter').value.trim().toLowerCase();
    if (reset) {
      list.replaceChildren();
      this.renderedEdits = 0;
    }
    const rows = [];
    for (let i = this.editHistory.length - 1; i >= (this.renderedEdits ?? 0); i--) {
      const {path, kind, time, number} = this.editHistory[i];
      if (filter && !path.toLowerCase().includes(filter)) continue;
      const split = path.lastIndexOf('/') + 1;
      const clock = new Date(time).toLocaleTimeString();
      rows.push(`<li data-index="${i}">
        <button class="edit-path" title="Show ${esc(path)} on map">${esc(path.slice(split))}<small>${esc(path.slice(0, split) || './')}</small></button>
        <div class="row"><span class="badge ${esc(kind)}">${esc(kind)}</span><time>${esc(clock)}</time>
        <button data-diff title="Open edit ${number} in a new tab" aria-label="View diff for ${esc(path)}, edit ${number}">Diff ↗</button></div>
      </li>`);
    }
    this.renderedEdits = this.editHistory.length;
    if (rows.length) list.insertAdjacentHTML('afterbegin', rows.join(''));
    $('editEmpty').hidden = !!list.childElementCount;
    $('editEmpty').textContent = filter ? 'No matching edits.' : 'Edits will appear here as the agent works.';
  }

  bind() {
    for (const input of document.querySelectorAll('[data-layer]')) input.addEventListener('change', () => {
      input.checked ? this.layers.add(input.dataset.layer) : this.layers.delete(input.dataset.layer);
      this.render();
    });
    $('resetLayers').addEventListener('click', () => {
      this.layers = new Set(['created', 'modified', 'deleted', 'read', 'references', 'active', 'impact', 'added']);
      for (const input of document.querySelectorAll('[data-layer]')) input.checked = true;
      this.render();
    });
    $('compare').addEventListener('change', () => { this.compare = $('compare').checked; this.render(); });
    $('hideNoise').addEventListener('change', () => { this.hideNoise = $('hideNoise').checked; this.render(); });
    $('pathFilter').addEventListener('input', () => {
      this.follow(false);
      this.pathFilter = $('pathFilter').value
      this.render()
      if (this.pathFilter.trim()) this.map.reveal(this.pathFilter.trim())
      else this.map.home()
    });
    $('search').addEventListener('input', () => this.search());
    $('search').addEventListener('keydown', event => {
      if (event.key === 'Escape') { $('search').value = ''; $('results').hidden = true; }
      if (event.key === 'Enter') {
        const first = $('results').querySelector('.result');
        if (first) first.click();
      }
    });
    $('results').addEventListener('click', event => {
      const button = event.target.closest('button.result');
      if (!button) return;
      this.follow(false);
      this.select(button.dataset.path, button.dataset.symbol || null, null);
      this.map.focus(button.dataset.path);
      $('results').hidden = true;
    });
    document.querySelectorAll('[data-zoom]').forEach(button => button.addEventListener('click', () => {
      this.map.level(button.dataset.zoom);
    }));
    $('fit').addEventListener('click', () => { this.follow(false); this.map.fit(); });
    $('follow').addEventListener('click', () => this.follow(!this.map.following));
    $('focus').addEventListener('click', () => {
      this.follow(false);
      this.map.focusMode = !this.map.focusMode;
      $('focus').setAttribute('aria-pressed', String(this.map.focusMode));
      if (this.map.focusMode) this.map.focus(this.selected);
      this.map.schedule();
    });
    $('closeDetails').addEventListener('click', () => {
      this.panel(false);
      this.selected = this.selectedEdge = this.selectedSymbol = null;
      this.map.focusMode = false;
      this.render();
    });
    $('togglePanel').addEventListener('click', () => this.panel($('details').hidden));
    $('toggleEdits').addEventListener('click', () => this.editPanel($('editPanel').hidden));
    $('closeEdits').addEventListener('click', () => {
      this.editPanel(false);
      $('toggleEdits').focus();
    });
    $('editFilter').addEventListener('input', () => this.renderEdits(true));
    $('editList').addEventListener('click', event => {
      const button = event.target.closest('button');
      if (!button) return;
      const {path, number} = this.editHistory[button.closest('li').dataset.index];
      if (button.hasAttribute('data-diff')) return this.openInspector('diff', path, number);
      this.follow(false);
      this.pathFilter = $('pathFilter').value = '';
      this.selected = path;
      this.selectedEdge = this.selectedSymbol = null;
      if (matchMedia('(max-width:1100px)').matches) this.editPanel(false);
      this.render();
      this.map.focus(path);
    });
    document.addEventListener('keydown', event => {
      if (event.key === '/' && !event.ctrlKey && !event.metaKey && !event.altKey && event.target.tagName !== 'INPUT') {
        event.preventDefault();
        $('search').focus();
      }
    });
    document.addEventListener('pointerdown', event => {
      if (!event.target.closest('.search')) $('results').hidden = true;
    });
    $('detailBody').addEventListener('click', event => {
      const action = event.target.closest('[data-action]');
      if (action) {
        if (action.dataset.action === 'source' || action.dataset.action === 'diff') this.openInspector(action.dataset.action);
        return;
      }
    });
    window.addEventListener('resize', () => this.map.schedule());
  }

  async load() {
    if (this.omp) await this.poll();
    else await this.pollMap();
  }

  async pollMap() {
    try {
      const response = await fetch(this.base + 'rpc', {method:'POST', headers:{'Content-Type':'application/json'}, body:JSON.stringify({jsonrpc:'2.0', id:1, method:'map', params:{}})});
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const snapshot = await response.text();
      if (this.connected && snapshot === this.lastMap) return;
      const body = JSON.parse(snapshot);
      if (body.error) throw new Error(body.error.message || 'Index failed');
      this.lastMap = snapshot;
      this.map.previews.clear();
      const result = body.result;
      this.root = result.root || this.root;
      this.displayFiles = new Map(result.files.map(file => [file.path, {...file, status:'existing'}]));
      this.displayBaseline ??= this.baseline(this.displayFiles);
      this.mapStatus = `${result.files.length} files · indexed`;
      this.connection(true);
      this.render();
    } catch (error) {
      this.mapStatus = `Map unavailable: ${error.message}`;
      this.connection(false);
      this.renderStatus();
    } finally {
      setTimeout(() => this.pollMap(), 1800);
    }
  }

  async poll() {
    try {
      const revision = this.revision < 0 ? '' : `&revision=${this.revision}`;
      const initial = !this.connected;
      const response = await fetch(`${this.base}events?offset=${this.offset}${revision}`);
      if (!response.ok) throw new Error(`HTTP ${response.status}`);
      const data = await response.json();
      if (!initial && !data.more && !data.events?.length && data.revision === this.revision) return;
      this.root = data.root || this.root;
      this.mapStatus = data.mapStatus || (this.displayBaseline ? 'Live session' : this.mapStatus);
      const active = new Set(data.active?.paths || []);
      const reading = new Set((data.reading?.items || []).map(item => item.path));
      const activityChanged = !active.isSubsetOf(this.active) || active.size !== this.active.size ||
        !reading.isSubsetOf(this.reading) || reading.size !== this.reading.size;
      this.activity = data.activity;
      this.active = active;
      this.reading = reading;
      const editCount = this.editHistory.length;
      for (const event of data.events || []) {
        this.apply(event, this.displayFiles);
        this.offset++;
      }
      if (this.editHistory.length !== editCount) {
        $('editCount').textContent = this.editHistory.length;
        if (!$('editPanel').hidden) this.renderEdits();
      }
      this.revision = data.revision;
      const paged = this.lastMore;
      this.lastMore = !!data.more;
      if (data.more) return this.poll();
      this.connection(true);
      if (!initial && !paged && !activityChanged && !data.events?.length) {
        this.renderStatus();
        return;
      }
      this.render(!initial);
    } catch (error) {
      this.lastMore = false;
      this.mapStatus = `Session unavailable: ${error.message}`;
      this.connection(false);
      this.renderStatus();
    } finally {
      // The server already holds this request until a revision or a heartbeat.
      if (!this.lastMore) setTimeout(() => this.poll(), this.connected ? 0 : 1200);
    }
  }

  connection(online) {
    this.connected = online;
    $('connection').classList.toggle('online', online);
    $('connection').textContent = online ? (this.omp ? 'Live' : 'Local') : 'Reconnecting';
  }

  apply(event, files) {
    if (event.type === 'mapStart') {
      files.clear();
      this.displayBaseline = null;
      this.activityPath = null;
      this.recent.clear();
      this.root = event.project || this.root;
      return;
    }
    if (event.type === 'project') return;
    if (event.type === 'mapReady') {
      this.displayBaseline ??= this.baseline(files);
      this.mapStatus = 'Live session';
      return;
    }
    if (['change', 'read', 'references'].includes(event.type)) {
      const references = event.type === 'references';
      const paths = references ? event.paths : [event.path];
      const kind = references ? (['Grep', 'Glob'].includes(event.tool) ? 'matched' : 'referenced') :
        event.type === 'read' ? 'read' : 'edited';
      const until = performance.now() + 3000;
      const fresh = this.connected || Date.now() - event.time < 3000;
      for (const path of paths) {
        if (!path || path.startsWith('/') || path.includes('://')) continue;
        if (fresh) {
          this.recent.delete(path);
          this.recent.set(path, {kind, until, tool:event.tool, count:paths.length, time:event.time, id:event.id});
        }
        if (event.type === 'change') {
          if (event.contentId != null) {
            if (!this.edits.has(path)) this.edits.set(path, []);
            const number = this.edits.get(path).push(event.contentId);
            this.editHistory.push({path, number, kind:event.kind, time:event.time});
          }
          continue;
        }
        let file = files.get(path);
        if (!file) {
          file = {path, status:'existing', symbols:[], edges:[]};
          files.set(path, file);
        }
        if (references) file.reference = kind;
        else {
          file.read = true;
          file.lastRead = this.offset + 1;
        }
      }
      if (event.type !== 'change') return;
    }
    if (event.type === 'edges') {
      const file = files.get(event.path);
      if (file && !file.native) file.edges = event.edges || [];
      return;
    }
    if (event.type === 'unit' || event.type === 'change') {
      const old = files.get(event.path);
      if (event.removed || event.kind === 'deleted') {
        const deleted = old || {path:event.path, symbols:[]};
        deleted.status = 'deleted';
        deleted.edges = [];
        deleted.deleted = true;
        files.set(event.path, deleted);
        return;
      }
      const file = old ? {...old} : {path:event.path, symbols:[], edges:[]};
      if (event.type === 'change') file.lastEdit = this.offset + 1;
      if (event.digest !== undefined) file.digest = event.digest;
      if (event.symbols !== undefined) file.symbols = event.symbols;
      if (event.contentId !== undefined) file.contentId = event.contentId;
      if (event.edges !== undefined) file.edges = event.edges;
      if (event.type === 'unit' && event.edges !== undefined) file.native = true;
      if (!event.baseline && !event.sync) {
        file.status = old?.status === 'created' || old?.status === 'deleted' ? 'created' : old ? 'modified' : 'created';
      } else if (!file.status || file.status === 'deleted') file.status = 'existing';
      if (event.sync && old && JSON.stringify(old.edges) !== JSON.stringify(file.edges)) file.impact = true;
      file.deleted = false;
      files.set(event.path, file);
    }
  }

  baseline(files) {
    const result = new Map();
    for (const file of files.values()) result.set(file.path, new Set((file.edges || []).map(edgeKey)));
    return result;
  }

  updateActivity() {
    clearTimeout(this.activityTimer);
    this.activityTimer = null;
    const now = performance.now();
    let latest;
    for (const [path, event] of this.recent) {
      if (event.until <= now) this.recent.delete(path);
      else {
        latest = path;
        if (!this.activityTimer) this.activityTimer = setTimeout(() => this.render(), Math.ceil(event.until - now));
      }
    }
    const newest = paths => {
      let last;
      for (const path of paths) {
        if (path && !path.startsWith('/') && !path.includes('://')) last = path;
      }
      return last;
    };
    this.currentPath = newest(this.active) || newest(this.reading) || latest;
    if (this.currentPath) this.activityPath = this.currentPath;
  }

  visibleFiles() {
    const query = this.pathFilter.trim().toLowerCase();
    const files = [];
    for (const file of this.displayFiles.values()) {
      if (query && !file.path.toLowerCase().includes(query)) continue;
      if (this.hideNoise && noisePath(file.path) && file.status === 'existing' &&
          !file.read && !file.reference && !this.active.has(file.path) && !this.reading.has(file.path)) continue;
      files.push(this.decorate(file));
    }
    // New files can be in flight before their first index update.
    if (this.omp) for (const path of new Set([...this.active, ...this.reading, ...this.recent.keys()])) {
      if (!path || this.displayFiles.has(path) || path.startsWith('/') || path.includes('://')) continue;
      if (!query || path.toLowerCase().includes(query))
        files.push(this.decorate({path, status:'existing', symbols:[], edges:[]}));
    }
    return files;
  }

  render(animate = false) {
    this.updateActivity();
    const files = this.visibleFiles();
    this.visiblePaths = new Set(files.map(file => file.path));
    if (!this.visiblePaths.has(this.selected)) {
      this.selected = this.selectedSymbol = this.selectedEdge = null;
      this.map.focusMode = false;
    }
    this.map.tracked = this.map.following && this.visiblePaths.has(this.activityPath) ? this.activityPath : null;
    this.map.trackingActive = !!this.currentPath;
    this.map.showImpact = this.layers.has('impact');
    this.map.update(files, this.selected, animate);
    $('root').textContent = this.root.split('/').filter(Boolean).at(-1) || 'Project';
    $('root').title = this.root;
    $('empty').hidden = files.length > 0;
    this.renderStatus();
    this.renderDetails();
  }

  decorate(file) {
    const result = {...file};
    if (!this.layers.has('read')) result.lastRead = undefined;
    if (!this.layers.has(file.status)) result.lastEdit = undefined;
    result.read = this.layers.has('read') && !!file.read;
    result.reading = this.layers.has('read') && this.reading.has(file.path);
    result.editing = this.layers.has('active') && this.active.has(file.path);
    result.active = result.reading || result.editing;
    const recent = this.recent.get(file.path)?.kind;
    if (!this.layers.has('references')) result.reference = undefined;
    const layer = recent === 'read' ? 'read' : recent === 'edited' ? 'active' : 'references';
    if (!result.active && recent && this.layers.has(layer)) result.recent = recent;
    result.impact = this.layers.has('impact') && !!file.impact;
    result.status = this.layers.has(file.status) ? file.status : 'existing';
    const baseline = this.displayBaseline?.get(file.path);
    result.edges = (file.edges || []).map(edge => ({...edge, added:this.compare && this.layers.has('added') && !!this.displayBaseline && !baseline?.has(edgeKey(edge))}));
    result.symbols = (file.symbols || []).map(symbol => ({...symbol, status:this.layers.has(file.status) ? file.status : 'existing'}));
    return result;
  }

  renderStatus() {
    const shown = this.visiblePaths?.size ?? 0;
    const total = Math.max(shown, this.displayFiles.size);
    const filter = total !== shown ? ` · ${shown}/${total} shown` : this.omp ? ` · ${total} files` : '';
    $('mapStatus').textContent = (this.mapStatus || 'Live session') + filter;
    const current = this.currentPath;
    const edit = this.active.has(current), read = this.reading.has(current);
    const recent = this.recent.get(current);
    const running = this.activity?.running.at(-1);
    const last = this.activity?.last;
    const name = current?.split('/').pop();
    const label = edit ? `Editing ${name}` : read ? `Reading ${name}` :
      running && !(running === 'Bash' && recent?.tool === 'Bash') ? `Running ${running}` :
      recent?.id?.startsWith('mod-') && last?.time >= recent.time && recent.id !== `mod-${last.id}` ? `Last tool: ${last.name}` :
      recent?.tool ? `${recent.tool} ${recent.kind} ${recent.count === 1 ? name : `${recent.count} files`}` :
      current ? `Just ${recent.kind} ${name}` :
      last ? `Last tool: ${last.name}` : 'Idle';
    if ($('activity').textContent !== label) $('activity').textContent = label;
    $('activity').className = edit ? 'editing' : read ? 'reading' : '';
    $('activity').title = current || '';
  }

  setZoom(level) {
    document.querySelectorAll('[data-zoom]').forEach(button => button.classList.toggle('active', button.dataset.zoom === level));
  }

  search() {
    const query = $('search').value.trim().toLowerCase();
    if (!query) { $('results').hidden = true; return; }
    const matches = [];
    for (const file of this.map.files || []) {
      if (file.path.toLowerCase().includes(query)) matches.push({path:file.path, symbol:null, label:file.path});
      for (const symbol of file.symbols || []) if (`${symbol.qualified} ${symbol.name}`.toLowerCase().includes(query)) matches.push({path:file.path, symbol:symbol.qualified, label:symbolName(symbol)});
      if (matches.length >= 30) break;
    }
    $('results').innerHTML = matches.slice(0, 10).map(match => `<button class="result" data-path="${esc(match.path)}" data-symbol="${esc(match.symbol || '')}">${esc(match.label)}<small>${esc(match.path)}</small></button>`).join('') || '<div class="result">No matches</div>';
    $('results').hidden = false;
  }

  select(path, symbol = null, edge = null) {
    this.selected = path;
    this.selectedEdge = edge;
    this.selectedSymbol = symbol ? symbolName(symbol) : null;
    this.panel(true);
    this.map.selected = path;
    this.map.schedule();
    this.renderDetails();
  }

  renderDetails() {
    $('focus').disabled = !this.selected;
    $('focus').setAttribute('aria-pressed', String(!!this.map.focusMode));
    const file = this.displayFiles.get(this.selected);
    if (!file) {
      this.detailKey = null;
      $('selectedTitle').textContent = 'Explore the map';
      $('detailBody').innerHTML = '<p class="hint">Select a file, symbol or connection on the map. Scroll to zoom, drag to pan, or press / to search.</p>';
      return;
    }
    $('selectedTitle').textContent = this.selectedSymbol || file.path.split('/').pop();
    const badges = [file.status, file.read && 'read', this.layers.has('read') && this.reading.has(file.path) && 'reading', this.layers.has('active') && this.active.has(file.path) && 'editing', file.impact && 'impact'].filter(Boolean);
    const detailKey = JSON.stringify([file.path, badges, file.symbols]);
    if (this.detailKey === detailKey) return;
    this.detailKey = detailKey;
    const symbols = (file.symbols || []).map(symbol => `<button class="symbol-item" data-action="select-symbol" data-symbol="${esc(symbol.qualified)}" title="${esc(symbol.qualified)}">${esc(symbolName(symbol))}<small>${esc(symbol.kind)} · lines ${symbol.line}–${symbol.end_line}</small></button>`).join('');
    $('detailBody').innerHTML = `<div class="detail-meta">${badges.map(badge => `<span class="badge ${esc(badge)}">${esc(badge)}</span>`).join('')}</div><div class="detail-path">${esc(file.path)}</div><div class="detail-actions"><button class="button" data-action="source" title="Open in a new tab">View source</button><button class="button" data-action="diff" title="Open in a new tab">View diff</button></div><section class="detail-section"><h3>Symbols · ${symbols ? file.symbols.length : 0}</h3><div class="symbol-list">${symbols || '<p class="empty-detail">No named symbols in this file.</p>'}</div></section>`;
    $('detailBody').querySelectorAll('[data-action="select-symbol"]').forEach(button => button.addEventListener('click', () => {
      this.selectedSymbol = symbolName(button.dataset.symbol);
      $('selectedTitle').textContent = this.selectedSymbol;
      this.follow(false);
      this.map.focus(file.path);
    }));
  }

  openInspector(view, path = this.selected, number) {
    const file = this.displayFiles.get(path);
    if (!path) return;
    const params = new URLSearchParams({path, mode:this.omp ? 'omp' : 'standalone'});
    if (view === 'diff') params.set('view', 'diff');
    if (number) params.set('edit', number);
    if (file?.id != null) params.set('id', file.id);
    const content = this.edits.get(path);
    if (content) params.set('content', content.join(','));
    const inspector = window.open(`${this.base}source.html?${params}`, '_blank');
    if (inspector) inspector.opener = null;
  }
}

function bindTheme() {
  const button = $('theme');
  const key = 'codemap.theme';
  const system = matchMedia('(prefers-color-scheme: dark)');
  let preference;
  try { preference = localStorage.getItem(key); } catch { /* Storage may be disabled. */ }
  function apply() {
    const dark = preference ? preference === 'dark' : system.matches;
    document.documentElement.style.colorScheme = dark ? 'dark' : 'light';
    button.setAttribute('aria-pressed', String(dark));
    button.title = dark ? 'Switch to light mode' : 'Switch to dark mode';
    const icon = dark
      ? '<circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M2 12h2m16 0h2M5 5l1.5 1.5m11 11L19 19M5 19l1.5-1.5m11-11L19 5"/>'
      : '<path d="M21 13A9 9 0 0 1 11 3a9 9 0 1 0 10 10Z"/>';
    button.innerHTML = `<svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">${icon}</svg>`;
  }
  button.addEventListener('click', () => {
    preference = button.ariaPressed === 'true' ? 'light' : 'dark';
    apply();
    try { localStorage.setItem(key, preference); } catch { /* Keep the tab preference. */ }
  });
  window.addEventListener('storage', event => {
    if (event.key !== key && event.key !== null) return;
    preference = event.newValue;
    apply();
  });
  system.addEventListener('change', apply);
  apply();
}

bindTheme();
if ($('map')) {
  const { SpatialMap } = await import('./spatial.js');
  new Atlas(SpatialMap);
} else {
  await import('./source.js');
}
