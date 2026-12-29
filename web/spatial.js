const colors = {
  referenced: 'light-dark(#087f78,#60daca)',
  existing: '#787990', created: 'light-dark(#009567,#58dcaa)', modified: 'light-dark(#c46a04,#ffbe65)', deleted: 'light-dark(#d83a5f,#ff7e96)',
  active: 'light-dark(#c46a04,#ffbe65)', editing: 'light-dark(#c46a04,#ffbe65)', read: 'light-dark(#2871de,#7dbaff)', reading: 'light-dark(#2871de,#7dbaff)', impact: 'light-dark(#8453d5,#bd9bff)', added: 'light-dark(#6644eb,#a692ff)',
}
const cellW = 240, cellH = 132, header = 44, gutter = 36, pageSize = 5
const folder = path => path.substring(0, path.lastIndexOf('/')) || '.'
const badgeColors = {
  py:'#81bcff', js:'#f6d96f', jsx:'#74d6fa', ts:'#69adff', tsx:'#69adff', rs:'#ffa989',
  go:'#57d4da', html:'#ff936e', css:'#b79cff', json:'#edd080', md:'#bac8d7', rb:'#ff8585',
}
const live = f => f.editing || f.reading || f.active
const interacting = f => live(f) || f.recent
const agentBadge = (file, x, y, scale = 1) => {
  const edit = file.editing || file.recent === 'edited'
  const reference = !live(file) && (file.recent === 'matched' || file.recent === 'referenced')
  const color = edit ? colors.editing : reference ? colors.referenced : colors.reading
  const icon = reference ? '<circle cx="-2" cy="-2" r="6"/><path d="M2 2L8 8"/>' : edit
    ? '<path d="M-7 7l1-5L4-8l4 4L-2 6zM2-6l4 4"/>'
    : '<path d="M-9 0Q0-13 9 0Q0 13-9 0Z"/><circle r="3"/>'
  return `<g data-agent="${edit ? 'edit' : reference ? 'reference' : 'read'}" transform="translate(${x} ${y}) scale(${scale})" pointer-events="none">
    ${dot(0, 0, 15, 'light-dark(white,#202133)')}${dot(0, 0, 14, `color-mix(in srgb, ${color} 15%, transparent)`)}
    <g fill="none" stroke="${color}" stroke-width="1.8" stroke-linejoin="round">${icon}</g></g>`
}
const folderIcon = (x, y) => `<path transform="translate(${x} ${y})" d="M1 3Q1 1 3 1H7L10 4H16Q18 4 18 6V13Q18 15 16 15H3Q1 15 1 13Z" stroke="light-dark(#755bf0,#ad9bff)" fill="light-dark(#dcd6ff,#443875)" stroke-width="1.4"/>`
const esc = s => String(s).replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('"', '&quot;')
const short = (s, n) => s.length <= n ? s : s.slice(0, Math.floor(n / 2)) + '…' + s.slice(1 - Math.ceil(n / 2))
const changed = item => item.status && item.status !== 'existing'
const activityOf = f => f.editing ? 'editing' : f.reading ? 'reading' : f.recent ||
  (changed(f) ? f.status : f.impact ? 'impact' : f.read ? 'read' : f.reference || 'existing')
const tint = f => {
  const activity = activityOf(f)
  return colors[activity === 'edited' ? 'editing' : activity === 'matched' ? 'referenced' : activity]
}
const clamp = (x, min, max) => Math.max(min, Math.min(max, x))
const center = b => ({ x: b.x + b.w / 2, y: b.y + b.h / 2 })
const rect = (b, r, fill, stroke = 'none', width = 1) =>
  `<rect x="${b.x}" y="${b.y}" width="${b.w}" height="${b.h}" rx="${r}" fill="${fill}" stroke="${stroke}" stroke-width="${width}"/>`
const text = (x, y, value, size, color, weight = 500, anchor = 'start') =>
  `<text x="${x}" y="${y}" fill="${color}" font-size="${size}" font-weight="${weight}" text-anchor="${anchor}">${esc(value)}</text>`
const dot = (x, y, r, color) => `<circle cx="${x}" cy="${y}" r="${r}" fill="${color}"/>`

function dependencyRoute({src, dst, edge}, rows, from = src, to = dst) {
  const a = rows.get(src)?.get(edge.from)
  const b = rows.get(dst)?.get(edge.to)
  if (from !== to) return route(a || from, b || to)
  if (!a || !b) return null
  // Adjacent rows touch. Route around their right edge instead of through the labels.
  const x = a.x + a.w - 8
  const y = a.y + a.h / 2, end = b.y + b.h / 2
  if (a === b) return `M${x} ${y-4} c20 -8 20 16 0 8`
  const bend = y < end ? 15 : 23
  return `M${x} ${y} C${x+bend} ${y} ${x+bend} ${end} ${x} ${end}`
}

// Keep opposite directions on opposite sides of the center line. Clip both ends
// to the actual node bounds so the arrowhead always lands outside the label.
function route(a, b) {
  const p = center(a), q = center(b)
  if (a === b) {
    const x = a.x + a.w
    return `M${x} ${p.y - 4} c22 -13 22 21 0 8`
  }
  const dx = q.x - p.x, dy = q.y - p.y
  const bend = Math.min(.13, 55 / Math.hypot(dx, dy))
  const x = (p.x + q.x) / 2 - dy * bend, y = (p.y + q.y) / 2 + dx * bend
  function end(c, box) {
    const t = .5 / Math.max(Math.abs(x - c.x) / box.w, Math.abs(y - c.y) / box.h)
    return `${c.x + (x - c.x) * t} ${c.y + (y - c.y) * t}`
  }
  return `M${end(p, a)} Q${x} ${y} ${end(q, b)}`
}

export class SpatialMap {
  constructor(container, onSelect, onLevel, onDirectory) {
    this.onSelect = onSelect
    this.onLevel = onLevel
    this.onDirectory = onDirectory
    this.order = new Map()
    this.pages = new Map()
    this.filePages = new Map()
    this.expanded = new Set(['.'])
    this.view = 'packages'
    this.treeMode = false
    this.nodes = new Map()
    this.groups = []
    this.links = []
    this.bundles = []
    this.pulses = new Map()
    this.previews = new Map()
    this.collapsed = new Set()
    this.motion = matchMedia('(prefers-reduced-motion: reduce)')
    this.following = false
    this.focusMode = false
    this.x = this.y = 0
    this.zoom = 1
    this.autoFit = true
    const host = document.createElement('div')
    host.style.cssText = 'position:relative;width:100%;height:100%;overflow:hidden;background:radial-gradient(ellipse at center,light-dark(#fafaff,#161724),light-dark(#f2f3fa,#10111b))'
    container.replaceChildren(host)
    const root = host.attachShadow({ mode: 'open' })
    root.innerHTML = `<style>
      svg {display:block;width:100%;height:100%;touch-action:none;user-select:none;cursor:grab;font-family:Inter,system-ui,sans-serif}
      [data-preview], [data-symbol] {font-family:ui-monospace,monospace}
      [data-package] > g:first-child > rect:first-child {stroke-dasharray:5 5}
      svg:active {cursor:grabbing} [data-hit] {cursor:pointer} text {pointer-events:none}
      output {position:absolute;pointer-events:none;padding:9px 12px;max-width:min(340px,80%);box-sizing:border-box;
        white-space:pre-line;overflow-wrap:anywhere;border:1px solid #3a526a;border-radius:8px;color:#dcecff;
        background:#191f24fa;box-shadow:0 6px 24px #0006;font:12px/1.6 system-ui}
      .scan,.flow,.editing,.impact,.activity-pulse {pointer-events:none;transform-box:fill-box;transform-origin:center}
      .appear,.remove {transform-box:fill-box;transform-origin:center}
      .scan {animation:scan 1.8s linear infinite}
      .editing {animation:breathe 1.4s ease-in-out infinite alternate}
      .impact {animation:breathe 2.2s ease-in-out infinite alternate}
      .flow {stroke-dasharray:3 18;stroke-linecap:round;animation:flow 1s linear infinite}
      .activity-pulse {animation:ripple 1.6s ease-out forwards}
      .appear {animation:appear .55s ease-out both}
      .remove {animation:remove .6s ease-out both}
      @keyframes scan {from {transform:translateY(0);opacity:0} 20%,80% {opacity:.85} to {transform:translateY(91px);opacity:0}}
      @keyframes flow {to {stroke-dashoffset:-42}}
      @keyframes breathe {from {opacity:.15} to {opacity:.85}}
      @keyframes ripple {from {transform:scale(.97);opacity:1} to {transform:scale(1.25);opacity:0}}
      @keyframes appear {from {transform:scale(.8);opacity:0} to {transform:scale(1);opacity:1}}
      @keyframes remove {from {transform:scale(1.04);opacity:1} to {transform:scale(.98);opacity:.5}}
      @media (prefers-reduced-motion:reduce) {* {animation:none!important}.activity-pulse,.scan {display:none}}
    </style><svg aria-label="Code dependency map" role="group">
      <defs><pattern id="grid" patternUnits="userSpaceOnUse" width="24" height="24">${dot(2, 2, 1, 'light-dark(#d9d9e8,#303145)')}</pattern>
      <g id="python"><path fill="#3776ab" d="M12 1C6 1 6 3 6 5v2h7v1H4C0 8 0 17 4 17h2v-3c0-2 2-3 4-3h5c2 0 3-1 3-3V5c0-2 0-4-6-4"/><circle cx="9" cy="4" r="1" fill="white"/><path fill="#ffbf35" d="M12 23c6 0 6-2 6-4v-2h-7v-1h9c4 0 4-9 0-9h-1v2c0 2-2 3-4 3h-5c-2 0-3 1-3 3v4c0 2 0 4 5 4"/><circle cx="15" cy="20" r="1" fill="white"/></g>
      <linearGradient id="scan" x2="0" y2="1"><stop stop-color="light-dark(#2871de,#7dbaff)" stop-opacity="0"/><stop offset="1" stop-color="light-dark(#2871de,#7dbaff)" stop-opacity=".45"/></linearGradient>
      ${['#9398b8', colors.added, '#6d55e4'].map((c, i) => `<marker id="arrow${i}" viewBox="0 0 8 8" refX="8" refY="4" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 L8 4 0 8 2 4Z" fill="${c}"/></marker>`).join('')}</defs>
      <rect width="100%" height="100%" fill="url(#grid)"/><g id="scene"></g></svg><output hidden></output>`
    this.svg = root.querySelector('svg')
    this.scene = root.querySelector('#scene')
    this.grid = root.querySelector('#grid')
    this.tip = root.querySelector('output')
    this.bindInput()
    new ResizeObserver(() => {
      if (this.autoFit) this.fit()
      else this.schedule()
    }).observe(host)
  }

  update(files, selectedPath, animate = true) {
    this.selected = selectedPath
    this.clearHover()
    const now = performance.now()
    const previous = this.byPath
    this.byPath = new Map(files.map(file => [file.path, file]))
    for (const path of this.previews.keys()) {
      const file = this.byPath.get(path)
      const old = previous?.get(path)
      if (!file || !old || file.contentId !== old.contentId || file.digest !== old.digest || file.lastEdit !== old.lastEdit || file.status !== old.status) this.previews.delete(path)
    }
    for (const [path, pulse] of this.pulses) {
      if (pulse.until <= now) this.pulses.delete(path)
    }
    if (!animate) this.pulses.clear()
    if (animate && previous) for (const file of files) {
      const old = previous.get(file.path)
      const completed = old && live(old) && !live(file)
      const kind = changed(file) && file.status !== old?.status ? file.status :
        file.lastEdit && file.lastEdit !== old?.lastEdit ? 'complete' :
        file.lastRead && file.lastRead !== old?.lastRead ? 'reading' :
        completed && old.editing ? 'complete' : live(file) && (!old || !live(old)) ? 'start' :
        file.impact && !old?.impact ? 'impact' : null
      if (kind) this.pulses.set(file.path, {kind, until:now + 1600})
    }
    for (const file of [...files].sort((a, b) => a.path.localeCompare(b.path))) {
      if (!this.order.has(file.path)) this.order.set(file.path, this.order.size)
    }
    this.files = files
    this.treeMode = files.length > 40
    if (this.treeMode) {
      if (this.tracked) {
        this.view = 'files'
        for (const file of files) {
          if (file.path === this.tracked || interacting(file)) this.expandPath(folder(file.path))
        }
        this.revealFile = this.tracked
      }
      this.layoutTree(files)
    } else {
      this.layout(files)
      if (this.tracked) this.collapsed.delete(this.nodes.get(this.tracked).group.name)
    }
    if (animate && this.showImpact) {
      for (const {src, dst} of this.links) {
        const cause = this.pulses.get(dst.f.path)
        if (cause?.until === now + 1600 && ['complete', 'modified', 'created'].includes(cause.kind) && !this.pulses.has(src.f.path)) {
          this.pulses.set(src.f.path, {kind:'impact', until:now + 1840})
        }
      }
    }
    const target = this.nodes.get(this.tracked)
    if (target) {
      const point = center(target)
      const current = this.camera || this
      if (point.x !== current.x || point.y !== current.y || this.autoFit)
        this.fly(point, this.followZoom ?? Math.max(current.zoom, 1.14))
    } else if (this.autoFit && files.length && (!previous?.size || previous.size !== files.length)) this.fit()
    this.schedule()
  }

  // Lay out the dependency DAG from roots at the top to leaves at the bottom.
  // Strongly connected components keep import cycles in one row instead of
  // causing a depth calculation to loop forever.
  layout(files) {
    this.nodes.clear()
    this.groups = []
    this.links = []
    this.bundles = []
    if (!files.length) return
    const nodes = new Map(files.map(file => [file.path, {
      f:file, x:0, y:0, w:cellW - 24, h:cellH - 12,
    }]))
    const outgoing = new Map([...nodes.keys()].map(path => [path, []]))
    for (const src of nodes.values()) {
      const targets = new Set()
      for (const edge of src.f.edges || []) {
        if (edge.target && nodes.has(edge.target) && edge.target !== src.f.path) targets.add(edge.target)
      }
      outgoing.set(src.f.path, [...targets])
    }

    let nextIndex = 0
    const indices = new Map(), low = new Map(), stack = [], onStack = new Set(), components = []
    const visit = path => {
      indices.set(path, nextIndex)
      low.set(path, nextIndex++)
      stack.push(path)
      onStack.add(path)
      for (const target of outgoing.get(path)) {
        if (!indices.has(target)) {
          visit(target)
          low.set(path, Math.min(low.get(path), low.get(target)))
        } else if (onStack.has(target)) {
          low.set(path, Math.min(low.get(path), indices.get(target)))
        }
      }
      if (low.get(path) !== indices.get(path)) return
      const component = []
      let member
      do {
        member = stack.pop()
        onStack.delete(member)
        component.push(member)
      } while (member !== path)
      components.push(component)
    }
    for (const path of nodes.keys()) if (!indices.has(path)) visit(path)
    const componentOf = new Map()
    components.forEach((component, id) => component.forEach(path => componentOf.set(path, id)))

    const componentEdges = components.map(() => new Set())
    const indegree = components.map(() => 0)
    for (const [src, targets] of outgoing) for (const target of targets) {
      const a = componentOf.get(src), b = componentOf.get(target)
      if (a !== b && !componentEdges[a].has(b)) {
        componentEdges[a].add(b)
        indegree[b]++
      }
    }
    const depths = components.map(() => 0), queue = []
    indegree.forEach((degree, id) => { if (!degree) queue.push(id) })
    for (let i = 0; i < queue.length; i++) {
      const a = queue[i]
      for (const b of componentEdges[a]) {
        depths[b] = Math.max(depths[b], depths[a] + 1)
        if (--indegree[b] === 0) queue.push(b)
      }
    }

    const rows = new Map()
    for (const node of nodes.values()) {
      const depth = depths[componentOf.get(node.f.path)] || 0
      if (!rows.has(depth)) rows.set(depth, [])
      rows.get(depth).push(node)
    }
    const depthsSorted = [...rows.keys()].sort((a, b) => a - b)
    let y = 0
    for (const depth of depthsSorted) {
      const clusters = new Map()
      for (const node of rows.get(depth).sort((a,b) => this.order.get(a.f.path) - this.order.get(b.f.path))) {
        const name = folder(node.f.path)
        if (!clusters.has(name)) clusters.set(name, {name, depth, files:[], counts:{}})
        const group = clusters.get(name)
        group.files.push(node)
        for (const key of [node.f.status, 'editing', 'reading', 'read', 'impact']) {
          if (key && (key === node.f.status || node.f[key])) group.counts[key] = (group.counts[key] || 0) + 1
        }
      }
      let line = [], width = 0, height = 0
      const place = () => {
        let x = -width / 2
        for (const group of line) {
          Object.assign(group, {x, y})
          group.files.forEach((node, i) => {
            Object.assign(node, {group, x:x + (i % group.cols) * cellW + 12, y:y + header + Math.floor(i / group.cols) * cellH})
            this.nodes.set(node.f.path, node)
          })
          this.groups.push(group)
          x += group.w + gutter
        }
        y += height + gutter
        line = []
        width = height = 0
      }
      for (const group of clusters.values()) {
        group.cols = Math.min(4, Math.ceil(Math.sqrt(group.files.length * 1.4)), group.files.length)
        group.w = group.cols * cellW
        group.h = header + Math.ceil(group.files.length / group.cols) * cellH
        if (width && width + gutter + group.w > 4 * cellW + 3 * gutter) place()
        line.push(group)
        width += (width ? gutter : 0) + group.w
        height = Math.max(height, group.h)
      }
      place()
      y += 14
    }

    const pairs = new Map()
    for (const src of this.nodes.values()) for (const edge of src.f.edges || []) {
      const dst = this.nodes.get(edge.target)
      if (!dst) continue
      const link = {src, dst, edge}
      this.links.push(link)
      if (src.group === dst.group) continue
      const key = [src.group.x, src.group.y, dst.group.x, dst.group.y].join(':')
      const pair = pairs.get(key)
      if (pair) {
        pair.count++
        if (edge.added && !pair.edge.added) Object.assign(pair, link)
      } else pairs.set(key, {...link, count:1})
    }
    this.bundles = [...pairs.values()].sort((a, b) => b.count - a.count)
  }

  layoutTree(files) {
    this.nodes.clear()
    this.groups = []
    this.visibleNodes = []
    this.links = []
    this.bundles = []
    const root = {path:'.', name:'project', files:[], children:new Map(), parent:null, depth:0}
    for (const file of files) {
      const parts = file.path.split('/')
      parts.pop()
      let parent = root
      for (const part of parts) {
        if (!parent.children.has(part)) parent.children.set(part, {
          path:parent.path === '.' ? part : parent.path + '/' + part,
          name:part, files:[], children:new Map(), parent, depth:parent.depth + 1,
        })
        parent = parent.children.get(part)
      }
      parent.files.push(file)
    }
    const counts = (dir, file) => {
      for (const key of [file.status, 'editing', 'reading', 'read', 'impact']) {
        if (key && (key === file.status || file[key])) dir.counts[key] = (dir.counts[key] || 0) + 1
      }
    }
    const measure = dir => {
      const priority = child => this.tracked?.startsWith(child.path + '/') ? 0 : 1
      dir.children = [...dir.children.values()].sort((a, b) => priority(a) - priority(b) || a.name.localeCompare(b.name))
      const rank = f => !this.tracked ? 0 : f.path === this.tracked ? 0 : interacting(f) ? 1 : 2
      dir.files.sort((a, b) => rank(a) - rank(b) || a.path.localeCompare(b.path))
      dir.counts = {}
      dir.count = dir.files.length
      for (const file of dir.files) counts(dir, file)
      for (const child of dir.children) {
        measure(child)
        dir.count += child.count
        for (const [key, value] of Object.entries(child.counts)) dir.counts[key] = (dir.counts[key] || 0) + value
      }
      return dir.count
    }
    measure(root)
    const visibleDirs = []
    const walk = dir => {
      visibleDirs.push(dir)
      if (this.expanded.has(dir.path)) for (const child of dir.children) walk(child)
    }
    walk(root)
    let cursor = 0
    for (const dir of visibleDirs) {
      Object.assign(dir, {x:24 + dir.depth * 62, y:cursor, w:300, h:72})
      this.groups.push(dir)
      this.visibleNodes.push(dir)
      cursor += 92
      if (this.view !== 'packages' && this.expanded.has(dir.path) && dir.files.length > 8) {
        dir.pageBar = {x:dir.x + 12, y:dir.y + dir.h + 4, w:276, h:20}
        cursor += 28
      }
      if (this.view !== 'packages' && this.expanded.has(dir.path)) {
        const pages = Math.max(1, Math.ceil(dir.files.length / 8))
        const index = this.revealFile ? dir.files.findIndex(file => file.path === this.revealFile) : -1
        if (index >= 0) this.filePages.set(dir.path, Math.floor(index / 8))
        const page = Math.min(this.filePages.get(dir.path) || 0, pages - 1)
        const count = Math.min(8, dir.files.length - page * 8)
        for (let i = 0; i < count; i++) {
          const file = dir.files[page * 8 + i]
          const node = {f:file, group:dir, parent:dir, x:dir.x + 62 + i % 2 * cellW,
            y:cursor + Math.floor(i / 2) * cellH, w:cellW - 24, h:cellH - 12}
          this.nodes.set(file.path, node)
          this.visibleNodes.push(node)
        }
        cursor += Math.ceil(count / 2) * cellH
      }
      cursor += 8
    }
    this.revealFile = null
    for (const src of this.nodes.values()) for (const edge of src.f.edges || []) {
      const dst = this.nodes.get(edge.target)
      if (dst) this.links.push({src, dst, edge})
    }
  }

  home() {
    this.fit()
  }

  fit() {
    this.camera = null
    this.autoFit = true
    const boxes = this.treeMode ? this.visibleNodes : this.groups
    const width = this.svg.clientWidth, height = this.svg.clientHeight
    if (!boxes?.length || !width || !height) return this.schedule()
    let left = Infinity, top = Infinity, right = -Infinity, bottom = -Infinity
    for (const box of boxes) {
      left = Math.min(left, box.x); top = Math.min(top, box.y)
      right = Math.max(right, box.x + box.w); bottom = Math.max(bottom, box.y + box.h)
    }
    this.fitZoom = Math.min(1.25, width / (right - left + 88), Math.max(100, height - 144) / (bottom - top))
    this.zoom = this.treeMode ? Math.max(.74, this.fitZoom) : this.fitZoom
    this.x = (left + right) / 2
    this.y = Math.min((top + bottom) / 2 + 12 / this.zoom, top + (height / 2 - 60) / this.zoom)
    this.schedule()
  }

  fly(target, zoom, wheel = false) {
    this.autoFit = false
    this.clearHover()
    this.camera = {x:target.x, y:target.y, zoom, wheel, start:performance.now(),
      fromX:this.x, fromY:this.y, fromZoom:this.zoom}
    this.schedule()
  }

  level(level) {
    if (this.following) {
      this.followZoom = level === 'packages' ? .54 : level === 'symbols' ? 1.85 : 1.1
      if (this.tracked) return this.fly(center(this.nodes.get(this.tracked)), this.followZoom)
    }
    if (this.treeMode) {
      this.view = level
      if (level !== 'packages' && this.selected && this.byPath.has(this.selected)) {
        this.expandPath(folder(this.selected))
        this.revealFile = this.selected
      }
      this.layoutTree(this.files)
    }
    if (level === 'packages') {
      this.fit()
      if (!this.treeMode) this.zoom = Math.min(this.zoom, .56)
      return
    }
    const node = this.nodes.get(this.selected) || this.nodes.values().next().value || this.groups[0]
    if (node) {
      if (!this.treeMode) this.collapsed.clear()
      this.fly(center(node), level === 'symbols' ? 1.85 : 1.1)
    }
  }

  expandPath(path) {
    this.expanded.add('.')
    let dir = ''
    for (const part of path.split('/')) {
      dir = dir ? dir + '/' + part : part
      this.expanded.add(dir)
    }
  }

  focus(path) {
    if (this.treeMode && this.byPath.has(path)) {
      this.expandPath(folder(path))
      this.revealFile = path
      this.view = 'files'
      this.layoutTree(this.files)
    }
    const node = this.nodes.get(path)
    if (node) {
      if (!this.treeMode) this.collapsed.delete(node.group.name)
      this.fly(center(node), Math.max(this.zoom, 1.14))
    }
  }

  reveal(path) {
    if (this.byPath?.has(path)) return this.focus(path)
    const dir = path.replace(/\/+$/, '') || '.'
    if (this.treeMode) {
      this.expandPath(dir)
      this.view = 'files'
      this.layoutTree(this.files)
    }
    const target = this.groups.find(group => (group.path ?? group.name) === dir)
    if (target) this.fly(this.treeMode ? {x:target.x + 260, y:target.y + this.svg.clientHeight / 2 - 54} : center(target), 1)
  }

  openDirectory(dir) {
    if (this.view !== 'packages' && this.expanded.has(dir.path)) {
      this.expanded.delete(dir.path)
      this.layoutTree(this.files)
      this.fly(center(dir), 1)
    } else this.reveal(dir.path)
  }

  schedule() {
    if (!this.frame) this.frame = requestAnimationFrame(() => {
      this.frame = null
      this.now = performance.now()
      const c = this.camera
      if (c) {
        const t = this.motion.matches ? 1 : Math.min(1, (this.now - c.start) / (c.wheel ? 145 : 390))
        const k = 1 - (1 - t) ** 3
        this.zoom = c.fromZoom + k * (c.zoom - c.fromZoom)
        const pan = c.wheel ? k * c.zoom / this.zoom : k
        this.x = c.fromX + pan * (c.x - c.fromX)
        this.y = c.fromY + pan * (c.y - c.fromY)
        if (t === 1) this.camera = null
        else this.schedule()
      }
      const scale = 2 ** (Math.log2(this.zoom) % 1)
      this.grid.setAttribute('patternTransform', 'translate(' + (this.svg.clientWidth/2 - this.x*this.zoom) + ' ' + (this.svg.clientHeight/2 - this.y*this.zoom) + ') scale(' + scale + ')')
      this.draw()
    })
  }

  draw() {
    if (this.treeMode) return this.drawTree()
    const z = this.zoom, width = this.svg.clientWidth / z, height = this.svg.clientHeight / z
    const left = this.x - width / 2, top = this.y - height / 2
    const level = z < .59 ? 'packages' : z < 1.58 ? 'files' : 'symbols'
    const far = level === 'packages', close = level === 'symbols'
    if (this.svg.dataset.level !== level) {
      this.svg.dataset.level = level
      this.onLevel(level)
    }
    this.scene.setAttribute('transform', `scale(${z}) translate(${-left} ${-top})`)
    this.hits = []
    const visible = box => box.x + box.w >= left && box.y + box.h >= top && box.x <= left + width && box.y <= top + height
    const unit = node => far || this.collapsed.has(node.group.name) ? node.group : node
    const active = this.hover?.node || this.nodes.get(this.selected) || (this.focusMode && [...this.nodes.values()].find(n => live(n.f)))
    const spotlight = this.hover?.group || (active && unit(active))
    const neighbors = new Set([spotlight]), rows = new Map()
    const priority = [[], [], []]
    for (const link of far ? this.bundles : this.links) {
      const a = unit(link.src), b = unit(link.dst)
      const related = a === spotlight || b === spotlight
      if (related) { neighbors.add(a); neighbors.add(b) }
      if (!visible(a) && !visible(b)) continue
      if (related) priority[0].push(link)
      else if (link.edge.added) priority[1].push(link)
      else priority[2].push(link)
    }
    let html = ''
    for (const g of this.groups) {
      if (!visible(g)) continue
      const picked = this.nodes.get(this.selected)?.group === g || this.selectedDirectory === g.name
      const accent = ['editing', 'reading', 'created', 'modified', 'deleted', 'impact', 'read'].find(key => g.counts[key])
      const border = picked ? '#9e8ded' : accent ? `color-mix(in srgb, ${colors[accent]} 47%, transparent)` : 'light-dark(#cfd1e1,#424358)'
      const size = far ? Math.min(25, 13 / z) : 14
      const count = String(g.files.length)
      const name = g.name === '.' ? 'project' : g.name
      const stats = Object.entries(g.counts).map(([k, v]) => `${v} ${k}`).join(' · ')
      const folded = !far && this.collapsed.has(g.name)
      const hit = this.hits.push({ group: g, tip: `${name} · ${count} files\n${stats}\nDouble-click to ${far || folded ? 'expand' : 'collapse'}` }) - 1
      const dim = far && this.tracked && this.trackingActive && !g.files.some(n => interacting(n.f))
      html += `<g data-package="${esc(g.name)}" opacity="${dim ? .4 : this.focusMode && far && spotlight && !neighbors.has(g) ? .26 : 1}">`
      html += `<g data-hit="${hit}">` + rect(g, 17, 'light-dark(#e9eaf577,#23243899)', border, 1 / z)
      html += folderIcon(g.x + 15, g.y + 14)
      html += text(g.x + 43, g.y + 27, short(name, Math.floor((g.w - 96) / (.63 * size))), size, 'light-dark(#53556e,#c0c3df)', 650)
      html += text(g.x + g.w - 18, g.y + 27, count, size, accent ? colors[accent] : 'light-dark(#62627d,#b5b8d5)', 600, 'end')
      if (folded) {
        html += text(g.x + 18, g.y + 64, `+ Show ${count} file${count === '1' ? '' : 's'}`, 13, colors.added)
      } else if (far) {
        for (const n of g.files) {
          if (!visible(n)) continue
          const f = n.f, p = center(n), hue = tint(f)
          const highlight = live(f) || this.selected === f.path || changed(f) || f.impact
          const tile = {x:n.x + 4, y:n.y + 10, w:n.w - 8, h:n.h - 20}
          html += rect(tile, 16, 'light-dark(#ffffff,#1b1c2b)', highlight ? hue : 'light-dark(#d7d9e9,#44465b)', (highlight ? 1.6 : 1) / z)
          html += interacting(f) ? agentBadge(f, p.x, p.y - 17, 1.5) : dot(p.x, p.y - 17, highlight ? 12 : 8, hue)
          html += text(p.x, p.y + 24, short(f.path.split('/').pop(), 15), 19, 'light-dark(#32334d,#dfe1fa)', 550, 'middle')
        }
      }
      html += '</g>'
      if (!far && !folded) for (const n of g.files) {
        if (visible(n)) html += this.card(n, close, !this.focusMode || !spotlight || neighbors.has(n) || spotlight === g || live(n.f), rows)
      }
      html += '</g>'
    }
    const shown = new Map()
    for (const links of priority) {
      for (const link of links) {
        if (shown.size >= 90) break
        const { src, dst, edge } = link
        const d = dependencyRoute(link, rows, unit(src), unit(dst))
        if (!d) continue
        const old = shown.get(d)
        if (!old || edge.added) shown.set(d, link)
      }
    }
    for (const [d, link] of [...shown].reverse()) {
      const { src, dst, edge, count } = link
      const related = unit(src) === spotlight || unit(dst) === spotlight
      const strong = this.hover?.link === link || related || live(src.f) || live(dst.f)
      const label = far ? `${src.group.name} → ${dst.group.name}\n${count} dependencies` : `${src.f.path} → ${dst.f.path}\n${edge.from} → ${edge.to}`
      const hit = this.hits.push({ link, tip: `${label}\n${edge.added ? 'New · ' : ''}${edge.kind} · line ${edge.line}` }) - 1
      html += this.connection(link, d, hit, strong, spotlight)
    }
    this.scene.innerHTML = html
  }

  connection({src, dst, edge, count}, d, hit, strong, spotlight) {
    const impact = src.f.impact || dst.f.impact
    const color = edge.added ? colors.added : impact ? colors.impact : strong ? 'light-dark(#7153ec,#b297ff)' : '#8285aa'
    const weight = (strong || edge.added ? 2 : 1.4) + (count ? Math.min(2, Math.log2(count) * .5) : 0)
    const flow = live(src.f) || live(dst.f) || this.hover?.link?.edge === edge
    const opacity = strong || edge.added || impact ? .96 : this.focusMode && spotlight ? .13 : .62
    return `<g data-edge="${esc(src.f.path)}" data-target="${esc(dst.f.path)}" data-added="${!!edge.added}" data-hit="${hit}" fill="none" opacity="${opacity}">
      <path d="${d}" stroke="${color}" stroke-width="${weight / this.zoom}" marker-end="url(#arrow${edge.added ? 1 : strong ? 2 : 0})"/>
      ${flow ? `<path class="flow" style="animation-delay:-${this.now % 1000}ms" d="${d}" stroke="light-dark(#653af5,#c3acff)" stroke-width="${2.2 / this.zoom}"/>` : ''}
      <path d="${d}" stroke="transparent" stroke-width="${11 / this.zoom}" pointer-events="stroke"/></g>`
  }

  drawTree() {
    const z = this.zoom, width = this.svg.clientWidth / z, height = this.svg.clientHeight / z
    const left = this.x - width / 2, top = this.y - height / 2
    const level = this.view === 'packages' || (this.tracked && z < .59) ? 'packages' : z >= 1.58 ? 'symbols' : 'files'
    if (this.svg.dataset.level !== level) {
      this.svg.dataset.level = level
      this.onLevel(level)
    }
    this.scene.setAttribute('transform', `scale(${z}) translate(${-left} ${-top})`)
    this.hits = []
    const visible = box => box.x + box.w >= left && box.y + box.h >= top && box.x <= left + width && box.y <= top + height
    let html = ''
    for (const node of this.visibleNodes) {
      const parent = node.parent
      if (!parent || !visible(node)) continue
      const x1 = parent.x + 26, y1 = parent.y + parent.h
      const x2 = node.x, y2 = node.y + node.h / 2
      html += `<path data-tree-edge d="M${x1} ${y1} V${y2 - 16} Q${x1} ${y2} ${x1 + 16} ${y2} H${x2}" fill="none" stroke="light-dark(#aaaaca,#515470)" stroke-width="${1.2 / z}"/>`
    }
    const rows = new Map()
    for (const dir of this.groups) {
      if (!visible(dir)) continue
      const open = this.view !== 'packages' && this.expanded.has(dir.path)
      const hit = this.hits.push({directory:dir, tip:`${dir.path}\n${dir.count} files\nDouble-click to ${open ? 'collapse' : 'expand'}`}) - 1
      const selected = this.selectedDirectory === dir.path
      const dim = this.trackingActive && this.tracked && dir.path !== '.' && !this.tracked.startsWith(dir.path + '/') && !dir.counts.reading && !dir.counts.editing
      html += `<g data-package="${esc(dir.path)}" data-hit="${hit}" opacity="${dim ? .4 : 1}">`
      html += rect({...dir,y:dir.y + 3}, 15, '#2722530b')
      html += rect(dir, 15, selected ? 'light-dark(#efecff,#373158)' : 'light-dark(#fff,#202133)', selected ? colors.added : 'light-dark(#d6d8e8,#43455f)', 1 / z)
      html += rect({x:dir.x + 14, y:dir.y + 16, w:40, h:40}, 12, 'light-dark(#f1efff,#393257)')
      html += folderIcon(dir.x + 25, dir.y + 28)
      html += text(dir.x + 67, dir.y + 31, short(dir.name, 20), 16, 'light-dark(#282841,#ebecfa)', 650)
      const stats = Object.entries(dir.counts).filter(([key]) => key !== 'existing').map(([key, value]) => `${value} ${key}`).join(' · ')
      const summary = `${dir.count} file${dir.count === 1 ? '' : 's'}` + (stats ? ` · ${stats}` : '')
      html += text(dir.x + 67, dir.y + 50, short(summary, 27), 12, 'light-dark(#666782,#acafcc)')
      const toggle = this.hits.push({toggle:dir, tip:open ? 'Collapse directory' : 'Expand directory'}) - 1
      html += `<g data-hit="${toggle}" transform="translate(${dir.x + dir.w - 30} ${dir.y + 36})">
        <circle r="17" fill="light-dark(#f6f6fb,#303149)"/><path d="M-2 -5L3 0L-2 5" transform="rotate(${open ? 90 : 0})" fill="none" stroke="light-dark(#585b73,#b6b8d2)" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"/></g>`
      const activity = dir.counts.editing ? colors.active : dir.counts.reading ? colors.read : dir.counts.created ? colors.created : dir.counts.modified ? colors.modified : null
      if (activity) html += rect({x:dir.x, y:dir.y, w:4, h:dir.h}, 2, activity)
      html += '</g>'
      if (dir.pageBar && this.view !== 'packages' && this.expanded.has(dir.path)) {
        const pages = Math.max(1, Math.ceil(dir.files.length / 8))
        const page = Math.min(this.filePages.get(dir.path) || 0, pages - 1)
        const bar = dir.pageBar
        const previous = this.hits.push({filePage:dir, page:(page + pages - 1) % pages, tip:'Previous files'}) - 1
        const next = this.hits.push({filePage:dir, page:(page + 1) % pages, tip:'Next files'}) - 1
        html += `<g data-hit="${previous}">${rect({x:bar.x, y:bar.y, w:70, h:bar.h}, 4, 'light-dark(#eceafc,#383354)')}${text(bar.x + 35, bar.y + 14, '‹ Prev', 9, 'light-dark(#5644ac,#c9bfff)', 500, 'middle')}</g>`
        html += `<g data-hit="${next}">${rect({x:bar.x + bar.w - 70, y:bar.y, w:70, h:bar.h}, 4, 'light-dark(#eceafc,#383354)')}${text(bar.x + bar.w - 35, bar.y + 14, `${page + 1}/${pages} ›`, 9, 'light-dark(#5644ac,#c9bfff)', 500, 'middle')}</g>`
      }
    }
    const active = this.hover?.node || this.nodes.get(this.selected) || (this.focusMode && [...this.nodes.values()].find(n => live(n.f)))
    const neighbors = new Set([active])
    for (const {src, dst} of this.links) {
      if (src === active || dst === active || live(src.f) || live(dst.f)) {
        neighbors.add(src)
        neighbors.add(dst)
      }
    }
    for (const node of this.nodes.values()) {
      if (visible(node)) html += this.card(node, level === 'symbols', !this.focusMode || !active || neighbors.has(node) || live(node.f), rows)
    }
    let shown = 0
    for (const link of this.links) {
      if (shown >= 40) break
      if (!visible(link.src) || !visible(link.dst)) continue
      const d = dependencyRoute(link, rows)
      if (!d) continue
      const strong = link.src === active || link.dst === active || live(link.src.f) || live(link.dst.f)
      const hit = this.hits.push({link, tip:`${link.src.f.path} → ${link.dst.f.path}\n${link.edge.kind} · line ${link.edge.line}`}) - 1
      html += this.connection(link, d, hit, strong || this.hover?.link === link, active)
      shown++
    }
    this.scene.innerHTML = html
  }

  preview(f, x, y) {
    let entry = this.previews.get(f.path)
    if (!entry) {
      entry = {lines:['Loading source…']}
      this.previews.set(f.path, entry)
      this.loadPreview(f.path).then(source => {
        entry.lines = source ? source.split(/\r?\n/, 9) : ['Empty file']
      }, () => { entry.lines = ['Source unavailable'] }).finally(() => {
        if (entry === this.previews.get(f.path)) this.schedule()
      })
    }
    let html = '<g data-preview="' + esc(f.path) + '" xml:space="preserve">'
    entry.lines.forEach((line, i) => {
      const color = line.startsWith('+') ? colors.created : line.startsWith('-') ? colors.deleted : 'light-dark(#2f3347,#daddf4)'
      html += text(x + 9, y + 34 + i * 9.5, line.replaceAll('\t', '  ').slice(0, 47), 6.8, color)
    })
    return html + '</g>'
  }

  card(node, close, lit, rows) {
    const { f, x, y, w, h } = node, selected = f.path === this.selected
    const pulse = this.pulses.get(f.path)
    const age = pulse ? this.now + 1600 - pulse.until : Infinity
    const kind = age < 1600 ? pulse.kind : null
    const activity = activityOf(f)
    const hue = tint(f)
    const tip = `${f.path}\n${activity} · ${f.symbols.length} symbols · ${f.edges.length} dependencies`
    const hit = this.hits.push({ node, tip }) - 1
    const dim = this.tracked && this.trackingActive && !interacting(f) && this.tracked !== f.path
    let html = `<g data-file="${esc(f.path)}" data-status="${esc(f.status)}" data-activity="${activity}" data-hit="${hit}" opacity="${dim ? .42 : lit ? 1 : .24}">`
    const stroke = selected ? colors.added : live(f) || changed(f) || f.impact ? hue : this.hover?.node === node ? '#9783f9' : 'light-dark(#d9daea,#43455f)'
    if (kind) {
      const color = kind === 'complete' ? colors.added : colors[kind] || hue
      html += `<g class="activity-pulse" style="animation-delay:${-age}ms">${rect(node, 12, 'none', color, 2)}</g>`
    }
    const animation = kind === 'created' ? 'appear' : kind === 'deleted' ? 'remove' : ''
    html += animation ? `<g class="${animation}" style="animation-delay:-${age}ms">` : '<g>'
    html += rect({...node, y:y + 4}, 15, '#23194909')
    html += rect({...node, y:y + 2}, 15, '#23194908')
    html += rect(node, 15, selected ? 'light-dark(#f5f2ff,#322d51)' : 'light-dark(#fff,#202133)', stroke, selected || live(f) ? 2 : 1)
    if (f.editing || kind === 'impact' || kind === 'modified') {
      const editing = f.editing || kind === 'modified'
      const color = editing ? colors.editing : colors.impact
      const transient = !f.editing
      html += `<g class="${editing ? 'editing' : 'impact'}" style="animation-delay:${transient ? -age : -this.now}ms${transient ? ';animation-iteration-count:1;animation-direction:reverse;animation-fill-mode:forwards' : ''}">${rect(node, 12, `color-mix(in srgb, ${color} 8%, transparent)`, `color-mix(in srgb, ${color} 40%, transparent)`, 6)}</g>`
    }
    const base = f.path.split('/').pop()
    const ext = base.includes('.') ? base.split('.').pop().toLowerCase() : 'file'
    const badge = Object.hasOwn(badgeColors, ext) ? badgeColors[ext] : '#97c8bb'
    if (!close) {
      html += rect({x:x + 15, y:y + 13, w:34, h:34}, 10, badge + '25')
      if (ext === 'py') html += `<use href="#python" x="${x+20}" y="${y+18}"/>`
      else html += text(x + 32, y + 34, ext.slice(0, 4).toUpperCase(), 11, 'light-dark(#44445a,#e3e5ff)', 700, 'middle')
      if (activity !== 'existing') {
        html += dot(x + w - 24 - activity.length * 6.6, y + 22, 3.5, hue)
        html += text(x + w - 14, y + 26, activity, 10.5, hue, 600, 'end')
      }
      html += text(x + 16, y + 73, short(base, 19), 17, 'light-dark(#24243a,#f2f2ff)', 680)
      html += text(x + 16, y + 99, `${f.symbols.length} symbol${f.symbols.length === 1 ? '' : 's'}  ·  ${f.edges.length} dep${f.edges.length === 1 ? '' : 's'}`, 13, 'light-dark(#686a83,#a9adc6)')
    } else {
      html += dot(x + 12, y + 13, 3, hue)
      html += text(x + 22, y + 16, short(base, 30), 9.5, 'light-dark(#252439,#f2f3ff)', 650)
    }
    if (f.reading || kind === 'reading') {
      const delay = f.reading ? this.now % 1800 : age
      html += `<g class="scan" style="animation-delay:-${delay}ms;animation-iteration-count:${f.reading ? 'infinite' : '1'};animation-fill-mode:forwards">${rect({x:x + 3, y:y + 3, w:w - 6, h:22}, 3, 'url(#scan)')}</g>`
    }
    html += '</g>'
    if (interacting(f)) html += agentBadge(f, x + w - 5, y + 1, close ? .72 : 1)
    if (!close) return html + '</g>'
    if (this.zoom >= 2.65 && this.loadPreview) html += this.preview(f, x, y)
    else if (!f.symbols.length) html += text(x + 11, y + 58, 'No symbols', 9, 'light-dark(#6f738a,#a2a4c4)')
    else {
      const pages = Math.ceil(f.symbols.length / pageSize), page = (this.pages.get(f.path) || 0) % pages
      const symbols = new Map()
      rows.set(node, symbols)
      for (let i = 0; i < pageSize; i++) {
        const s = f.symbols[page * pageSize + i]
        if (!s) break
        const row = { x: x + 4, y: y + 23 + i * 15, w: w - 8, h: 15 }
        symbols.set(s.qualified, row)
        const id = this.hits.push({ node, symbol: s, tip: `${s.qualified}\n${s.kind} · ${s.status || 'existing'} · lines ${s.line}–${s.end_line}` }) - 1
        html += `<g data-symbol="${esc(s.qualified)}" data-hit="${id}">` + rect(row, 3, i % 2 ? 'transparent' : 'light-dark(#6253cf0a,#b3a1ff12)')
        html += text(x + 10, row.y + 9.5, s.kind[0].toUpperCase(), 8, 'light-dark(#7251ce,#b29cff)')
        html += text(x + 23, row.y + 9.5, short(s.name, 24), 9, changed(s) ? tint(s) : 'light-dark(#42415d,#d7d9ed)') + '</g>'
      }
      if (pages > 1) for (const step of [-1, 1]) {
        const id = this.hits.push({ node, page: (page + step + pages) % pages, tip: step < 0 ? 'Previous symbols' : 'Next symbols' }) - 1
        const bx = x + (step < 0 ? 6 : w / 2)
        html += `<g data-hit="${id}" data-page="${step}">` + rect({ x: bx, y: y + h - 16, w: w / 2 - 6, h: 15 }, 4, 'light-dark(#eceafc,#383354)')
        html += text(bx + w / 4 - 3, y + h - 5, step < 0 ? '‹ Prev' : `${page + 1}/${pages} ›`, 8.5, 'light-dark(#5644ac,#c9bfff)', 500, 'middle') + '</g>'
      }
    }
    return html + '</g>'
  }

  clearHover() {
    this.hover = null
    this.tip.hidden = true
  }

  bindInput() {
    const svg = this.svg, pointers = new Map()
    let down, moved, lastDirectory
    const point = e => {
      const b = svg.getBoundingClientRect()
      return { x: e.clientX - b.left - b.width / 2, y: e.clientY - b.top - b.height / 2 }
    }
    const hit = e => this.hits?.[e.target.closest('[data-hit]')?.dataset.hit]
    const move = (a, b, factor, wheel = false) => {
      const target = wheel && this.camera?.wheel ? this.camera.zoom : this.zoom
      const zoom = clamp(target * factor, Math.min(.12, this.fitZoom || 1), 4)
      if (this.following && (wheel || pointers.size > 1)) {
        this.followZoom = zoom
        if (this.tracked) return this.fly(center(this.nodes.get(this.tracked)), zoom, true)
      }
      const x = this.x + a.x / this.zoom - b.x / zoom
      const y = this.y + a.y / this.zoom - b.y / zoom
      if (this.treeMode && factor !== 1) {
        const view = zoom < .59 ? 'packages' : 'files'
        if ((view === 'packages') !== (this.view === 'packages')) {
          this.view = view
          this.layoutTree(this.files)
        }
      }
      if (wheel) return this.fly({x, y}, zoom, true)
      this.x = x
      this.y = y
      this.zoom = zoom
      this.autoFit = false
      this.clearHover()
      this.schedule()
    }
    svg.addEventListener('wheel', e => {
      e.preventDefault()
      const p = point(e)
      move(p, p, Math.exp(-e.deltaY * (e.deltaMode ? .05 : e.ctrlKey ? .009 : .002)), true)
    }, { passive: false })
    svg.addEventListener('pointerdown', e => {
      if (e.button !== 0) return
      svg.setPointerCapture(e.pointerId)
      pointers.set(e.pointerId, point(e))
      down = hit(e)
      moved = pointers.size > 1
    })
    svg.addEventListener('pointermove', e => {
      const p = point(e), old = pointers.get(e.pointerId)
      if (old) {
        if (!moved && Math.hypot(old.x - p.x, old.y - p.y) < 4) return
        if (!moved && pointers.size === 1) {
          this.camera = null
          this.onManual?.()
        }
        moved = true
        pointers.set(e.pointerId, p)
        if (pointers.size === 1) move(old, p, 1)
        else {
          const other = [...pointers.values()].find(q => q !== p)
          const mid = q => ({ x: (q.x + other.x) / 2, y: (q.y + other.y) / 2 })
          const dist = q => Math.max(1, Math.hypot(q.x - other.x, q.y - other.y))
          move(mid(old), mid(p), dist(p) / dist(old))
        }
        return
      }
      const item = hit(e)
      if (this.hover?.node !== item?.node || this.hover?.group !== item?.group || this.hover?.link !== item?.link) this.schedule()
      if (!item) return this.clearHover()
      this.hover = item
      const tip = this.tip
      if (tip.textContent !== item.tip) tip.textContent = item.tip
      tip.hidden = false
      const x = p.x + svg.clientWidth / 2, y = p.y + svg.clientHeight / 2
      tip.style.left = `${Math.max(0, Math.min(x + 14, svg.clientWidth - tip.offsetWidth - 6))}px`
      tip.style.top = `${Math.max(0, y + tip.offsetHeight + 20 < svg.clientHeight ? y + 14 : y - tip.offsetHeight - 12)}px`
    })
    svg.addEventListener('pointerleave', () => { this.clearHover(); this.schedule() })
    svg.addEventListener('pointercancel', e => { pointers.delete(e.pointerId); moved = true })
    svg.addEventListener('pointerup', e => {
      if (!pointers.delete(e.pointerId) || moved || !down) return
      this.onManual?.()
      const { group, node, symbol, page, link, directory, filePage, toggle } = down
      this.clearHover()
      this.schedule()
      if (toggle) {
        this.selectedDirectory = toggle.path
        this.openDirectory(toggle)
        this.onDirectory?.(toggle.path)
      } else if (filePage) {
        this.filePages.set(filePage.path, page)
        this.view = 'files'
        this.layoutTree(this.files)
      } else if (directory || group) {
        const dir = directory || group
        const path = directory ? dir.path : dir.name
        const now = performance.now()
        const twice = lastDirectory?.path === path && now - lastDirectory.time < 450
        lastDirectory = twice ? null : {path, time:now}
        this.selectedDirectory = path
        if (!twice) this.onDirectory?.(path)
        if (directory && twice) this.openDirectory(directory)
        else if (group && twice && this.zoom >= .59) {
          if (!this.collapsed.delete(path)) this.collapsed.add(path)
        } else if (group && this.zoom < .59) {
          this.collapsed.delete(path)
          const zoom = clamp(Math.min(svg.clientWidth / (group.w + gutter), (svg.clientHeight - 130) / (group.h + gutter)), .88, 1.36)
          this.fly(center(group), zoom)
        }
      } else if (page !== undefined) this.pages.set(node.f.path, page)
      else if (link) this.onSelect(link.src.f.path, null, link.edge)
      else this.onSelect(node.f.path, symbol?.qualified ?? null, null)
    })
  }
}
