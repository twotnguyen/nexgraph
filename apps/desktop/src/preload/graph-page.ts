/// <reference lib="dom" />
// Preload của khung nhúng các trang trong `.nexgraph/` (ADR 0024).
// Chạy trong isolated world của trang; nói chuyện với main world qua postMessage vì
// `network`/`nodesDS` của graph.html là khai báo top-level, không phải thuộc tính window.
import { contextBridge, ipcRenderer, webFrame } from 'electron'
import { COMMUNITY_PAGE_FILE, GRAPH_PAGE_LOCALE_CHANNEL, GRAPH_PAGE_NODE_CHANNEL, GRAPH_PAGE_THEME_CHANNEL } from '@nexgraph/contracts/graph-pages'

export const PAGE_NODE_CHANNEL = GRAPH_PAGE_NODE_CHANNEL
export const PAGE_THEME_CHANNEL = GRAPH_PAGE_THEME_CHANNEL
export const PAGE_LOCALE_CHANNEL = GRAPH_PAGE_LOCALE_CHANNEL

const fileName = (): string => {
  try {
    return decodeURIComponent(location.pathname.replace(/^\/+/, ''))
  } catch {
    return ''
  }
}
const PAGE = fileName()
// Trang cộng đồng do main sinh cũng có `showInfo`/`nodesDS` như graph.html → dùng chung cầu nối.
const KIND: 'graph' | 'tree' | 'callflow' | 'other' =
  PAGE === 'graph.html' || PAGE === COMMUNITY_PAGE_FILE ? 'graph' : PAGE === 'GRAPH_TREE.html' ? 'tree' : PAGE.endsWith('-callflow.html') ? 'callflow' : 'other'

/** Bọc `showInfo` — vis-network 9.1.6 không phát `selectNode` khi `selectNodes()` (spike A3 §3.3). */
const BRIDGE = `(function () {
  if (window.__nxBridge) return 'ok';
  if (typeof network === 'undefined') return 'no-network-yet';
  function send(id, via) {
    var n = null;
    try { n = (typeof nodesDS !== 'undefined') ? nodesDS.get(id) : null; } catch (e) {}
    window.postMessage({ __nx: true, kind: 'node', via: via, id: String(id),
      label: n ? n.label : null, source_file: n ? n.source_file : null,
      source_location: n ? (n.source_location || null) : null,
      community: n && typeof n.community === 'number' ? n.community : null,
      member_count: n && typeof n.member_count === 'number' ? n.member_count : null,
      tab: ${JSON.stringify(KIND)} }, '*');
  }
  var orig = window.showInfo;
  if (typeof orig === 'function' && !window.__nxOrigShowInfo) {
    window.__nxOrigShowInfo = orig;
    window.showInfo = function (id) {
      var r = orig.apply(this, arguments);
      try { send(id, 'showInfo'); } catch (e) {}
      return r;
    };
  }
  network.on('click', function (p) { p.nodes.forEach(function (id) { send(id, 'canvas-click'); }); });
  window.__nxBridge = { send: send, hooked: typeof orig === 'function' };
  return 'ok';
})()`

async function installBridge(): Promise<boolean> {
  for (let i = 0; i < 120; i++) {
    try {
      if (await webFrame.executeJavaScript(BRIDGE) === 'ok') return true
    } catch {
      // Trang còn đang parse.
    }
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return false
}

let lastId = ''
let lastAt = 0
function onNode(data: { id: string; label?: string | null; source_file?: string | null; source_location?: string | null; via?: string | null; community?: number | null; member_count?: number | null }): void {
  const now = Date.now()
  // Một cú bấm đi qua cả showInfo lẫn network click → gửi hai lần.
  if (data.id === lastId && now - lastAt < 250) return
  lastId = data.id
  lastAt = now
  ipcRenderer.send(PAGE_NODE_CHANNEL, {
    id: data.id, label: data.label ?? null, source_file: data.source_file ?? null,
    source_location: data.source_location ?? null, via: data.via ?? null, tab: KIND,
    community: typeof data.community === 'number' ? data.community : null,
    member_count: typeof data.member_count === 'number' ? data.member_count : null
  })
}

window.addEventListener('message', (event) => {
  if (event.source !== window) return
  const data = event.data as { __nx?: boolean; kind?: string } | null
  if (!data || data.__nx !== true || data.kind !== 'node') return
  onNode(data as { id: string })
})

const SAFE_DIAGRAM_NODE_ID_RE = /^[A-Za-z0-9_.:/#-]{1,256}$/

export function openDiagramNode(rawNodeId: unknown): boolean {
  if (typeof rawNodeId !== 'string') return false
  const nodeId = rawNodeId.trim()
  if (
    !nodeId
    || nodeId.startsWith('__')
    || nodeId === 'constructor'
    || nodeId === 'prototype'
    || nodeId.includes('..')
    || nodeId.includes('://')
    || !SAFE_DIAGRAM_NODE_ID_RE.test(nodeId)
  ) {
    return false
  }
  onNode({ id: nodeId, label: null, source_file: null, source_location: null, via: 'diagram-node-id' })
  return true
}

if (typeof contextBridge?.exposeInMainWorld === 'function') {
  contextBridge.exposeInMainWorld('nexgraphPage', {
    openNode: (nodeId: string) => openDiagramNode(nodeId)
  })
}

// Đường chọn nút không đi qua showInfo: đọc lại lựa chọn của vis sau click,
// hoặc ánh xạ theo đúng `data-node-id` (tuyệt đối không dùng nhãn văn bản làm đường dẫn tệp).
document.addEventListener('click', (event) => {
  const target = event.target as Element | null
  if (!target) return
  if (KIND === 'other') {
    const tagged = target.closest?.('.nx-diagram-card .mermaid svg [data-node-id], .mermaid svg [data-node-id]')
    openDiagramNode(tagged?.getAttribute('data-node-id'))
    return
  }
  if (!target.closest?.('#graph, #search-results, .neighbor-link')) return
  setTimeout(() => {
    void webFrame.executeJavaScript('typeof network !== "undefined" ? JSON.stringify(network.getSelectedNodes()) : "[]"')
      .then((ids: string) => {
        for (const id of JSON.parse(ids || '[]') as string[]) {
          void webFrame.executeJavaScript(`window.__nxBridge && window.__nxBridge.send(${JSON.stringify(id)}, 'click-fallback')`)
        }
      })
      .catch(() => {})
  }, 80)
}, true)

// Sơ đồ Nex đã ghim (`.nx-diagram-card`): tô nền nút/cạnh tối riêng, không đụng màu cộng đồng inline của callflow.
// GRAPH_TREE.html và trang callflow không có theme: app bơm CSS tối/sáng (vá phía NexGraph).
// P2-06: viền chữ `#tree-svg` phải khoá đúng `#tree-svg` để không phủ nét đen 3px lên chữ SVG Mermaid;
// đồng thời đặt nền tối/chữ sáng tương phản cao cho `.edgeLabel` / `.labelBkg` của cả callflow cũ đã cache.
export const THEME_CSS = `
html.nx-dark { background: #0d1117 !important; }
html.nx-dark body { background: #0d1117 !important; color: #d7dde5 !important; }
html.nx-dark h1, html.nx-dark h2, html.nx-dark h3 { color: #e6edf3 !important; background: none !important; -webkit-text-fill-color: currentColor !important; }
html.nx-dark .controls button, html.nx-dark .mermaid-toolbar button { background:#1e293b !important; color:#e6edf3 !important; border-color:#334155 !important; }
html.nx-dark #tree-container, html.nx-dark .container, html.nx-dark .card, html.nx-dark #tree-svg { background:#0d1117 !important; color:#d7dde5 !important; border-color:#253042 !important; }
html.nx-dark #tree-svg .link { stroke:#475569 !important; }
html.nx-dark #tree-svg .node circle { fill:#111a2e !important; stroke:#4da3ff !important; }
html.nx-dark #tree-svg .node text, html.nx-dark #tree-svg text { fill:#d7dde5 !important; stroke:#0d1117 !important; stroke-width:3px !important; stroke-opacity:0.95 !important; }
html.nx-dark #tree-svg .node text tspan { fill:#d7dde5 !important; stroke:#0d1117 !important; }
html.nx-dark #tree-svg .node text tspan[data-nx-count] { fill:#7dd3fc !important; }
html.nx-dark .mermaid svg .edgeLabel rect, html.nx-dark .mermaid svg .edgeLabel .label rect, html.nx-dark .mermaid svg .edgeLabel .background { fill:#1e293b !important; stroke:#475569 !important; stroke-width:1px !important; opacity:1 !important; rx:4px; ry:4px; }
html.nx-dark .mermaid svg .edgeLabel .labelBkg, html.nx-dark .mermaid svg .labelBkg { background-color:#1e293b !important; color:#e5e7eb !important; border:1px solid #475569 !important; border-radius:4px !important; padding:1px 6px !important; }
html.nx-dark .mermaid svg .edgeLabel .labelBkg:empty, html.nx-dark .mermaid svg .labelBkg:empty { display:none !important; }
html.nx-dark .mermaid svg .edgeLabel, html.nx-dark .mermaid svg .edgeLabel span, html.nx-dark .mermaid svg .edgeLabel p { background-color:transparent !important; color:#e5e7eb !important; }
html.nx-dark .mermaid svg .edgeLabel text, html.nx-dark .mermaid svg .edgeLabel text tspan { fill:#e5e7eb !important; stroke:none !important; stroke-width:0 !important; font-weight:500; }
html.nx-dark .mermaid svg .node text, html.nx-dark .mermaid svg .node text tspan { fill:#e5e7eb !important; stroke:none !important; stroke-width:0 !important; }
html.nx-dark .nx-diagram-card .mermaid svg .node rect, html.nx-dark .nx-diagram-card .mermaid svg .node polygon, html.nx-dark .nx-diagram-card .mermaid svg .node circle, html.nx-dark .nx-diagram-card .mermaid svg .node ellipse, html.nx-dark .nx-diagram-card .mermaid svg .node path { fill:#1e293b !important; stroke:#818cf8 !important; }
html.nx-dark .nx-diagram-card .mermaid svg .flowchart-link, html.nx-dark .nx-diagram-card .mermaid svg .edgePath path, html.nx-dark .nx-diagram-card .mermaid svg path.relation, html.nx-dark .nx-diagram-card .mermaid svg .messageLine0, html.nx-dark .nx-diagram-card .mermaid svg .messageLine1 { stroke:#94a3b8 !important; }
html.nx-dark .nx-diagram-card .mermaid svg marker path, html.nx-dark .nx-diagram-card .mermaid svg .arrowheadPath, html.nx-dark .nx-diagram-card .mermaid svg .arrowMarkerPath { fill:#94a3b8 !important; stroke:#94a3b8 !important; }
html.nx-light { --bg:#f7f8fa; --surface:#ffffff; --border:#d8dee6; --text:#111827; --muted:#4b5563; --accent:#2563eb; }
html.nx-light body { background:#f7f8fa !important; color:#111827 !important; }
html.nx-light .mermaid-toolbar { background:rgba(255,255,255,0.92) !important; border-color:#d8dee6 !important; }
html.nx-light .mermaid-toolbar button { background:#f1f5f9 !important; color:#111827 !important; border-color:#cbd5e1 !important; }
html.nx-light .mermaid svg .edgeLabel text, html.nx-light .mermaid svg .edgeLabel text tspan, html.nx-light .mermaid svg .node text, html.nx-light .mermaid svg .node text tspan { stroke:none !important; stroke-width:0 !important; }
.mermaid .nodeLabel, .mermaid foreignObject { overflow: visible !important; }
`

// GUI-04: ẩn mã nguồn Mermaid thô cho tới khi dựng xong SVG + hiện trạng thái đang dựng mượt.
const CALLFLOW_UX_CSS = `
:root { --nx-mermaid-loading: "Đang dựng sơ đồ…"; }
.mermaid:not(.is-enhanced):not(.nx-mermaid-fallback) {
  color: transparent !important;
  font-size: 0 !important;
  line-height: 0 !important;
  min-height: 220px !important;
  display: flex !important;
  align-items: center;
  justify-content: center;
  user-select: none;
  overflow: hidden !important;
}
.mermaid:not(.is-enhanced):not(.nx-mermaid-fallback)::before {
  content: var(--nx-mermaid-loading);
  color: var(--muted, #94a3b8);
  font-size: 13px;
  line-height: 1.5;
  font-family: system-ui, -apple-system, sans-serif;
}
.mermaid.is-enhanced .mermaid-viewport svg {
  max-width: 100%;
}
`

function ensureCallflowUxStyle(): void {
  if (KIND !== 'callflow') return
  if (document.getElementById('nx-callflow-ux')) return
  const host = document.head ?? document.documentElement
  if (!host) return
  const style = document.createElement('style')
  style.id = 'nx-callflow-ux'
  style.textContent = CALLFLOW_UX_CSS
  host.appendChild(style)
}

// Chèn ngay lúc preload nạp để tránh chớp mã nguồn Mermaid thô trước DOMContentLoaded.
ensureCallflowUxStyle()

let callflowObserverInstalled = false
let callflowObserver: MutationObserver | null = null
let callflowFallbackTimer = 0
let localeObserver: MutationObserver | null = null

function fitCallflowDiagrams(): void {
  if (KIND !== 'callflow') return
  document.querySelectorAll<HTMLElement>('.mermaid.is-enhanced').forEach((container) => {
    if (container.dataset.nxAutoFit === '1') return
    const fitBtn = container.querySelector<HTMLButtonElement>('.mermaid-toolbar button[data-action="fit"]')
    if (!fitBtn) return
    const resetBtn = container.querySelector<HTMLButtonElement>('.mermaid-toolbar button[data-action="reset"]')
    container.dataset.nxAutoFit = '1'
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        // P2-06: HTML callflow mới (`nxFitV2 === '1'`) đã tự khoá kích thước 1:1 theo viewBox và
        // căn vừa <= 100%; gọi `fit` một lần nữa khi bố cục ổn định. Với tệp cũ đã cache không có
        // `nxFitV2`, khoá SVG về kích thước viewBox trước khi căn để tránh phóng đôi 127% cắt khung.
        if (container.dataset.nxFitV2 === '1') {
          fitBtn.click()
          return
        }
        const viewport = container.querySelector<HTMLElement>('.mermaid-viewport')
        const svg = viewport?.querySelector<SVGSVGElement>('svg')
        const vb = svg?.viewBox?.baseVal
        if (svg && viewport && vb && vb.width > 0 && vb.height > 0) {
          svg.setAttribute('width', String(vb.width))
          svg.setAttribute('height', String(vb.height))
          svg.style.width = `${vb.width}px`
          svg.style.height = `${vb.height}px`
          svg.style.maxWidth = 'none'
          svg.style.display = 'block'
          const availWidth = viewport.clientWidth - 48
          if (availWidth > 0 && vb.width <= availWidth && resetBtn) {
            resetBtn.click()
            return
          }
        }
        fitBtn.click()
      })
    })
  })
}

function installCallflowUx(): void {
  if (KIND !== 'callflow') return
  ensureCallflowUxStyle()
  fitCallflowDiagrams()
  if (callflowObserverInstalled || typeof MutationObserver === 'undefined' || !document.body) return
  callflowObserverInstalled = true
  callflowObserver = new MutationObserver(() => {
    fitCallflowDiagrams()
    if (pendingLocale !== null) applyCallflowLocale(pendingLocale !== 'en')
  })
  callflowObserver.observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ['class'] })
  // An toàn: nếu Mermaid lỗi không dựng được sau 8 giây, hiện lại nội dung để không kẹt mãi.
  callflowFallbackTimer = window.setTimeout(() => {
    callflowFallbackTimer = 0
    document.querySelectorAll<HTMLElement>('.mermaid:not(.is-enhanced)').forEach((el) => {
      if (!el.querySelector('svg')) el.classList.add('nx-mermaid-fallback')
    })
  }, 8000)
}

function applyCallflowLocale(vi: boolean): void {
  if (KIND !== 'callflow') return
  document.documentElement.style.setProperty('--nx-mermaid-loading', JSON.stringify(vi ? 'Đang dựng sơ đồ…' : 'Rendering diagram…'))
  const labels: Record<string, [string, string]> = {
    fit: ['Vừa', 'Fit'],
    reset: ['Đặt lại', 'Reset']
  }
  const titles: Record<string, [string, string]> = {
    'zoom-out': ['Thu nhỏ', 'Zoom out'],
    'zoom-in': ['Phóng to', 'Zoom in'],
    fit: ['Vừa khung nhìn', 'Fit width'],
    reset: ['Đặt lại 100%', 'Reset view']
  }
  document.querySelectorAll<HTMLButtonElement>('.mermaid-toolbar button[data-action]').forEach((btn) => {
    const action = btn.dataset.action ?? ''
    if (labels[action]) {
      const next = vi ? labels[action][0] : labels[action][1]
      if (btn.textContent !== next) btn.textContent = next
    }
    if (titles[action]) {
      const nextTitle = vi ? titles[action][0] : titles[action][1]
      if (btn.title !== nextTitle) btn.title = nextTitle
    }
  })
}

let pendingLocale: unknown = null
let applyingLocale = false
let observerInstalled = false
let treeFitTimer = 0
let treeSettleTimer = 0
let treeControlsWired = false

function fitTreeSvgWidth(): void {
  if (KIND !== 'tree') return
  const svg = document.getElementById('tree-svg') as SVGSVGElement | null
  const g = svg?.querySelector('g') as SVGGElement | null
  if (!svg || !g) return
  try {
    const tf = g.getAttribute('transform') ?? ''
    const m = /translate\(\s*([-\d.]+)/.exec(tf)
    const tx = m ? Number(m[1]) : 450
    // Vendor GRAPH_TREE.html cố định margin.left = 450 khiến gốc lệch phải ở 1280×800 và đẩy nhánh cấp 1 ra ngoài.
    // Dịch SVG bằng marginLeft âm theo đúng bề rộng nhãn nút gốc (không xung đột D3 transition) để gốc + nhánh con hiện gọn.
    const rootText = g.querySelector('g.node text') as SVGGraphicsElement | null
    let minLeft = -140
    if (rootText) {
      try {
        const rbb = rootText.getBBox()
        if (Number.isFinite(rbb.x)) minLeft = rbb.x
      } catch { /* dùng giá trị mặc định -140 */ }
    }
    const desiredLeft = Math.min(tx, Math.max(96, Math.ceil(-minLeft + 32)))
    const shift = Math.max(0, Math.round(tx - desiredLeft))
    svg.style.marginLeft = shift > 0 ? `-${shift}px` : ''

    const bb = g.getBBox()
    const needed = Math.ceil(tx + bb.x + bb.width + 120)
    const current = Number(svg.getAttribute('width') ?? 0)
    if (Number.isFinite(needed) && needed > current) {
      svg.setAttribute('width', String(needed))
    }
  } catch {
    // getBBox có thể ném lỗi khi SVG chưa hiện trong layout.
  }
}

function scheduleTreeFit(withSettle = false): void {
  if (KIND !== 'tree') return
  if (!treeFitTimer) {
    treeFitTimer = window.setTimeout(() => {
      treeFitTimer = 0
      fitTreeSvgWidth()
    }, 120)
  }
  if (withSettle) {
    if (treeSettleTimer) window.clearTimeout(treeSettleTimer)
    treeSettleTimer = window.setTimeout(() => {
      treeSettleTimer = 0
      fitTreeSvgWidth()
    }, 620)
  }
}

function wireTreeControls(): void {
  if (KIND !== 'tree' || treeControlsWired) return
  const controls = document.querySelector('.controls')
  if (!controls) return
  treeControlsWired = true
  controls.addEventListener('click', () => {
    const container = document.getElementById('tree-container')
    if (container) container.scrollLeft = 0
    scheduleTreeFit(true)
  })
}

function localizeCommunityText(orig: string, vi: boolean): string {
  if (!vi) return orig
  const m = /^Community\s+(\d+)$/.exec(orig.trim())
  if (m) return `Cộng đồng ${m[1]}`
  if (orig.startsWith('Cluster around ')) return `Cụm quanh ${orig.slice('Cluster around '.length)}`
  return orig
}

function localizeTreeDom(vi: boolean): void {
  const h1 = document.querySelector('h1')
  if (h1?.textContent) {
    const orig = (h1 as HTMLElement).dataset.nxOrig ?? h1.textContent
    ;(h1 as HTMLElement).dataset.nxOrig = orig
    h1.textContent = vi ? orig.replace(/—\s*Knowledge Graph\b/i, '— Đồ thị tri thức') : orig
  }
  const btnMap: Record<string, string> = {
    'Expand All': 'Mở rộng tất cả',
    'Collapse All': 'Thu gọn tất cả',
    'Reset View': 'Đặt lại khung nhìn'
  }
  document.querySelectorAll<HTMLButtonElement>('.controls button').forEach((btn) => {
    const orig = btn.dataset.nxOrig ?? btn.textContent?.trim() ?? ''
    if (!orig) return
    btn.dataset.nxOrig = orig
    btn.textContent = vi ? (btnMap[orig] ?? orig) : orig
  })
  document.querySelectorAll<SVGTSpanElement>('#tree-svg text tspan').forEach((span) => {
    const text = span.textContent ?? ''
    if (!text) return
    const orig = span.dataset.nxOrig ?? text
    if (/\(Total Count:\s*\d+\)/.test(orig)) {
      span.dataset.nxOrig = orig
      span.setAttribute('data-nx-count', '1')
      const next = vi ? orig.replace(/\(Total Count:\s*(\d+)\)/g, '(Tổng số: $1)') : orig
      if (span.textContent !== next) span.textContent = next
    }
  })
  scheduleTreeFit(true)
}

function applyTheme(pref: unknown): void {
  const value = pref === 'light' ? 'light' : 'dark'
  if (KIND === 'graph') {
    try {
      localStorage.setItem('graphify-theme', value)
    } catch {
      // Trang vẫn đổi theme trong phiên dù không lưu được.
    }
    void webFrame.executeJavaScript(`(function(){try{applyTheme(${JSON.stringify(value)});}catch(e){}return document.documentElement.getAttribute('data-theme')})()`).catch(() => {})
    return
  }
  let style = document.getElementById('nx-theme')
  if (!style) {
    style = document.createElement('style')
    style.id = 'nx-theme'
    style.textContent = THEME_CSS
    document.head.appendChild(style)
  }
  const classes = document.documentElement.classList
  classes.toggle('nx-dark', value === 'dark')
  classes.toggle('nx-light', value === 'light')
}

function applyLocale(raw: unknown): void {
  if (applyingLocale) return
  applyingLocale = true
  try {
    const vi = raw !== 'en'
    if (KIND === 'tree') {
      localizeTreeDom(vi)
      return
    }
    if (KIND === 'callflow') {
      applyCallflowLocale(vi)
      return
    }
    const themeLabels: Record<string, string> = vi
      ? { light: 'Sáng', dark: 'Tối', system: 'Hệ thống' }
      : { light: 'Light', dark: 'Dark', system: 'System' }
    document.querySelectorAll<HTMLButtonElement>('[data-theme-choice]').forEach((btn) => {
      const key = btn.dataset.themeChoice ?? ''
      if (themeLabels[key]) btn.textContent = themeLabels[key]
    })
    const search = document.getElementById('search') as HTMLInputElement | null
    if (search) search.placeholder = vi ? 'Tìm nút…' : 'Search nodes...'
    const infoTitle = document.querySelector('#info-panel h3')
    if (infoTitle) infoTitle.textContent = vi ? 'Thông tin nút' : 'Node Info'
    const emptyInfo = document.querySelector('#info-content .empty')
    if (emptyInfo) {
      const next = vi ? 'Chọn một nút để xem chi tiết' : 'Click a node to inspect it'
      if (emptyInfo.textContent !== next) emptyInfo.textContent = next
    }
    const legendTitle = document.querySelector('#legend-wrap h3')
    if (legendTitle) {
      const isCommunity = PAGE === COMMUNITY_PAGE_FILE
      legendTitle.textContent = vi ? (isCommunity ? 'Loại nút' : 'Cộng đồng') : (isCommunity ? 'Types' : 'Communities')
    }
    const selectAllLabel = document.querySelector('#legend-wrap label, #select-all-wrap label')
    if (selectAllLabel) {
      for (const node of [...selectAllLabel.childNodes]) {
        if (node.nodeType === Node.TEXT_NODE && node.textContent?.trim()) {
          node.textContent = vi ? ' Chọn tất cả' : ' Select All'
        }
      }
    }
    document.querySelectorAll<HTMLElement>('.legend-label').forEach((el) => {
      const text = el.textContent ?? ''
      if (!text) return
      const orig = el.dataset.nxOrig ?? text
      el.dataset.nxOrig = orig
      const next = localizeCommunityText(orig, vi)
      if (el.textContent !== next) el.textContent = next
    })
    const stats = document.getElementById('stats')
    if (stats?.textContent) {
      const orig = stats.dataset.nxOrig ?? stats.textContent
      stats.dataset.nxOrig = orig
      const next = vi
        ? orig
          .replace(/\bnodes?\b/g, 'nút')
          .replace(/\bedges?\b/g, 'cạnh')
          .replace(/\bcommunit(?:y|ies)\b/g, 'cộng đồng')
          .replace(/\btop (\d+) of (\d+)\b/g, 'top $1 / $2')
        : orig
      if (stats.textContent !== next) stats.textContent = next
    }
    const commHead = document.getElementById('community-name')
    if (commHead) {
      for (const node of [...commHead.childNodes]) {
        if (node.nodeType === Node.TEXT_NODE && /Community:|Cộng đồng:/.test(node.textContent ?? '')) {
          node.textContent = vi ? 'Cộng đồng: ' : 'Community: '
        }
      }
    }
    const commMeta = document.getElementById('community-meta')
    if (commMeta?.textContent) {
      const orig = commMeta.dataset.nxOrig ?? commMeta.textContent
      commMeta.dataset.nxOrig = orig
      const next = vi
        ? orig.replace(/\bmembers?\b/g, 'thành viên').replace(/showing (\d+) by degree/g, 'hiển thị $1 nút liên kết cao')
        : orig
      if (commMeta.textContent !== next) commMeta.textContent = next
    }
  } finally {
    applyingLocale = false
  }
}

function installLocaleObserver(): void {
  if (observerInstalled || typeof MutationObserver === 'undefined') return
  const targets = KIND === 'tree'
    ? [document.getElementById('tree-svg')].filter(Boolean)
    : [document.getElementById('info-content'), document.getElementById('legend'), document.getElementById('stats')].filter(Boolean)
  if (!targets.length) return
  observerInstalled = true
  localeObserver = new MutationObserver(() => {
    if (applyingLocale) return
    if (pendingLocale !== null) applyLocale(pendingLocale)
    else if (KIND === 'tree') scheduleTreeFit(true)
  })
  for (const target of targets) {
    localeObserver.observe(target as Node, { childList: true, subtree: true, characterData: false })
  }
}

function disposeObserversAndTimers(): void {
  if (callflowFallbackTimer) {
    window.clearTimeout(callflowFallbackTimer)
    callflowFallbackTimer = 0
  }
  if (treeFitTimer) {
    window.clearTimeout(treeFitTimer)
    treeFitTimer = 0
  }
  if (treeSettleTimer) {
    window.clearTimeout(treeSettleTimer)
    treeSettleTimer = 0
  }
  callflowObserver?.disconnect()
  callflowObserver = null
  callflowObserverInstalled = false
  localeObserver?.disconnect()
  localeObserver = null
  observerInstalled = false
}

window.addEventListener('pagehide', disposeObserversAndTimers)

ipcRenderer.on(PAGE_THEME_CHANNEL, (_event, pref: unknown) => applyTheme(pref))
ipcRenderer.on(PAGE_LOCALE_CHANNEL, (_event, locale: unknown) => {
  pendingLocale = locale
  installLocaleObserver()
  applyLocale(locale)
})

window.addEventListener('DOMContentLoaded', () => {
  ensureCallflowUxStyle()
  installLocaleObserver()
  wireTreeControls()
  installCallflowUx()
  if (pendingLocale !== null) applyLocale(pendingLocale)
  if (KIND === 'graph') {
    void installBridge().then((ok) => {
      if (pendingLocale !== null) applyLocale(pendingLocale)
      ipcRenderer.send(PAGE_NODE_CHANNEL, { id: '__bridge__', bridge: ok, tab: KIND, via: 'boot' })
    })
  } else {
    scheduleTreeFit(true)
    ipcRenderer.send(PAGE_NODE_CHANNEL, { id: '__boot__', tab: KIND, via: 'boot' })
  }
})
window.addEventListener('load', () => {
  ensureCallflowUxStyle()
  installLocaleObserver()
  wireTreeControls()
  installCallflowUx()
  if (pendingLocale !== null) applyLocale(pendingLocale)
  scheduleTreeFit(true)
})
