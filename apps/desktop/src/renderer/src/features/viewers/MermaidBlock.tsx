import { useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode } from 'react'
import { eventToStroke } from '../../shared/lib/commands'
import { errorMsg } from '../../shared/lib/errorText'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../shared/lib/escapeStack'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { useDebounced } from '../../shared/lib/useDebounced'
import { useTheme } from '../../shared/lib/useTheme'
import { registerActiveLocalShortcuts } from '../../shared/lib/viewShortcuts'
import { tr } from '../../i18n/strings'
import { loadMermaid } from './mermaidLoader'

// Mermaid xoá phần tử cùng id trong tài liệu khi vẽ, nên mỗi lần vẽ dùng id mới để không xoá sơ đồ đã chèn.
let sequence = 0

export const MERMAID_VIEWER_LIMITS = Object.freeze({
  maxEdges: 500,
  maxSourceLength: 50_000,
  maxNodes: 500,
  maxCachedCoordinate: 100_000
})

const FORBIDDEN_MERMAID_RE =
  /(?:<\s*\/?\s*(?:script|iframe)\b|\bon[a-z0-9_-]+\s*=|(?:javascript|vbscript)\s*:|data\s*:\s*text\/html|https?:\/\/)/i
const EDGE_OP_RE =
  /(?:<-->|<<-->>|-->|-\.->|==>|->>|-->>|---|--x|--o|\.\.>|<\|--|\*--|o--|\.\.\|>)/g
const HTML_TAG_RE = /<[^>]*>/g
const LINE_COL_RE = /(?:on\s+line\s+|at\s+line\s+|line\s+)(\d+)(?:\s*(?:,?\s*col(?:umn)?\s*|:)\s*(\d+))?/i
const COLON_LINE_COL_RE = /\b(\d+):(\d+)\b/
const SAFE_NODE_ID_RE = /^[A-Za-z0-9_.:/-]{1,256}$/

export interface MermaidErrorDetail {
  shortMessage: string
  line: number | null
  column: number | null
}

export interface LayoutCacheInput {
  width: number
  height: number
  nodes: { id: string; x: number; y: number; width: number; height: number }[]
  edges?: { from: string; to: string }[]
}

/** Chuẩn hoá lỗi Mermaid thành đúng 1 dòng tất định có `line:col` (không chứa HTML thô). */
export function formatMermaidError(error: unknown): MermaidErrorDetail {
  const raw = error instanceof Error ? error.message : typeof error === 'string' ? error : ''
  const oneLine = raw.replace(HTML_TAG_RE, '').replace(/\s+/g, ' ').trim() || 'Lỗi cú pháp sơ đồ Mermaid'
  let line: number | null = null
  let column: number | null = null
  const m = LINE_COL_RE.exec(oneLine)
  if (m) {
    line = Number(m[1])
    if (m[2]) column = Number(m[2])
  } else {
    const colon = COLON_LINE_COL_RE.exec(oneLine)
    if (colon) {
      line = Number(colon[1])
      column = Number(colon[2])
    }
  }
  let shortMessage = oneLine
  if (line !== null) {
    const locTag = column !== null ? `${line}:${column}` : `${line}:1`
    const hasLineWord = new RegExp(`\\bline\\s+${line}\\b`, 'i').test(shortMessage)
    if (!shortMessage.includes(locTag) && (!hasLineWord || column !== null)) {
      shortMessage = `${shortMessage} (${locTag})`
    }
  }
  if (shortMessage.length > 220) {
    shortMessage = `${shortMessage.slice(0, 219).trimEnd()}…`
  }
  return { shortMessage, line, column }
}

/** Kiểm biên cứng layout cache trên renderer trước khi sử dụng. */
export function validateLayoutCache(
  raw: unknown,
  allowedNodeIds?: ReadonlySet<string>
): LayoutCacheInput | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null
  const obj = raw as Record<string, unknown>
  const finitePos = (v: unknown): v is number =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= MERMAID_VIEWER_LIMITS.maxCachedCoordinate
  const finiteCoord = (v: unknown): v is number =>
    typeof v === 'number' && Number.isFinite(v) && Math.abs(v) <= MERMAID_VIEWER_LIMITS.maxCachedCoordinate

  if (!finitePos(obj.width) || !finitePos(obj.height)) return null
  if (!Array.isArray(obj.nodes) || obj.nodes.length > MERMAID_VIEWER_LIMITS.maxNodes) return null
  if (obj.edges !== undefined && (!Array.isArray(obj.edges) || obj.edges.length > MERMAID_VIEWER_LIMITS.maxEdges)) {
    return null
  }
  const seen = new Set<string>()
  const nodes: LayoutCacheInput['nodes'] = []
  for (const item of obj.nodes) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    const n = item as Record<string, unknown>
    if (
      typeof n.id !== 'string' ||
      !SAFE_NODE_ID_RE.test(n.id) ||
      n.id === '__proto__' ||
      n.id === 'constructor' ||
      n.id === 'prototype' ||
      seen.has(n.id)
    ) {
      return null
    }
    if (allowedNodeIds && !allowedNodeIds.has(n.id)) return null
    if (!finiteCoord(n.x) || !finiteCoord(n.y) || !finitePos(n.width) || !finitePos(n.height)) return null
    seen.add(n.id)
    nodes.push({ id: n.id, x: n.x, y: n.y, width: n.width, height: n.height })
  }
  const edges: NonNullable<LayoutCacheInput['edges']> = []
  for (const item of Array.isArray(obj.edges) ? obj.edges : []) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null
    const e = item as Record<string, unknown>
    if (typeof e.from !== 'string' || typeof e.to !== 'string') return null
    if (!seen.has(e.from) || !seen.has(e.to)) return null
    edges.push({ from: e.from, to: e.to })
  }
  return { width: obj.width, height: obj.height, nodes, edges }
}

/** Kiểm nguồn Mermaid phía client trước khi gọi `mermaid.render`. */
export function checkMermaidSourceBounds(source: string): Message | null {
  if (!source.trim()) return msg('Nội dung sơ đồ Mermaid trống (1:1)')
  if (source.length > MERMAID_VIEWER_LIMITS.maxSourceLength) {
    return msg('Sơ đồ vượt giới hạn {max} ký tự (1:1)', { max: MERMAID_VIEWER_LIMITS.maxSourceLength })
  }
  if (FORBIDDEN_MERMAID_RE.test(source)) {
    return msg('Sơ đồ chứa thẻ hoặc URL ngoài không được phép (1:1)')
  }
  const edgeCount = source.match(EDGE_OP_RE)?.length ?? 0
  if (edgeCount > MERMAID_VIEWER_LIMITS.maxEdges) {
    return msg('Sơ đồ vượt giới hạn {max} cạnh (1:1)', { max: MERMAID_VIEWER_LIMITS.maxEdges })
  }
  return null
}

/**
 * Ánh xạ phần tử bấm trong SVG Mermaid nghiêm ngặt theo allowlist `node_id`.
 * Tuyệt đối không dùng nhãn văn bản (`textContent`) làm đường dẫn tệp hay ID suy đoán.
 */
export function resolveMermaidClickNodeId(
  target: Element | null,
  allowedNodeIds: ReadonlySet<string>
): string | null {
  if (!target || allowedNodeIds.size === 0) return null
  const el = target.closest?.('[data-node-id], [data-id], g.node[id], [id]')
  if (!el) return null

  const explicit = el.getAttribute('data-node-id') ?? el.getAttribute('data-id')
  if (explicit && allowedNodeIds.has(explicit)) return explicit

  const svgId = el.getAttribute('id')
  if (!svgId) return null
  if (allowedNodeIds.has(svgId)) return svgId

  // Mermaid sinh id dạng `flowchart-<nodeId>-<idx>`, `node-<nodeId>-<idx>`, hoặc `mermaid-<ts>-flowchart-<nodeId>-<idx>`.
  const prefixed = /^(?:mermaid-\d+-)?(?:flowchart|node|state|class|er)-(.+?)-\d+$/.exec(svgId)
  if (prefixed && allowedNodeIds.has(prefixed[1])) return prefixed[1]
  return null
}

// Mermaid đo chữ ngay sau khi gán style, còn quy tắc prefers-reduced-motion của app đặt transition-duration 0.01ms cho mọi phần tử nên số đo lấy giữa chừng chuyển tiếp và bố cục hỏng.
// Vẽ trong vùng nháp riêng đã tắt chuyển tiếp (xem markdown-preview.css); nó cũng giữ phần tử tạm của mermaid khỏi lộ ở cuối trang.
function scratchArea(): HTMLElement {
  let area = document.querySelector<HTMLElement>('.md-mermaid-scratch')
  if (!area) {
    area = document.body.appendChild(document.createElement('div'))
    area.className = 'md-mermaid-scratch'
    area.setAttribute('aria-hidden', 'true')
  }
  return area
}

export interface MermaidBlockProps {
  code: string
  children?: ReactNode
  /** Cho phép phóng to trong lightbox (dùng thống nhất cho .mmd, chat, preview). */
  allowLightbox?: boolean
  /** Cho phép chỉnh sửa trực tiếp mã nguồn thô khi xem/preview `.mmd` hoặc khi cú pháp lỗi. */
  editable?: boolean
  onChange?: (nextCode: string) => void
  /** Tập `node_id` được phép mở khi người dùng bấm vào phần tử trong sơ đồ. */
  allowedNodeIds?: ReadonlySet<string> | readonly string[]
  onNodeSelect?: (nodeId: string) => void
  /** Layout cache (sẽ bị loại bỏ nếu vi phạm biên). */
  cachedLayout?: unknown
  title?: string
  /** Nút thao tác phụ hiển thị cùng hàng với nút Phóng to ở góc trên-phải sơ đồ. */
  extraActions?: ReactNode
}

/** Vẽ khối ```mermaid hoặc tệp `.mmd` thành SVG bằng đúng một bản mermaid-11.min.js dùng chung với trang đồ thị. */
export function MermaidBlock({
  code,
  children,
  allowLightbox = false,
  editable = false,
  onChange,
  allowedNodeIds,
  onNodeSelect,
  cachedLayout,
  title,
  extraActions
}: MermaidBlockProps) {
  const theme = useTheme()
  // Gõ liên tục trong khung bên cạnh: chỉ vẽ khi nội dung đứng yên, lần đầu vẽ ngay.
  const source = useDebounced(code, 250)
  const [result, setResult] = useState<{ svg?: string; error?: Message }>({})
  const [lightboxOpen, setLightboxOpen] = useState(false)
  const [lightboxZoom, setLightboxZoom] = useState(1)
  const generationRef = useRef(0)
  const zoomButtonRef = useRef<HTMLButtonElement | null>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)

  const allowedSet = useMemo(() => {
    if (!allowedNodeIds) return null
    return allowedNodeIds instanceof Set ? allowedNodeIds : new Set(allowedNodeIds)
  }, [allowedNodeIds])

  const validatedCache = useMemo(
    () => (cachedLayout === undefined ? null : validateLayoutCache(cachedLayout, allowedSet ?? undefined)),
    [cachedLayout, allowedSet]
  )

  useEffect(() => {
    const gen = ++generationRef.current
    let live = true
    setResult({})

    const boundError = checkMermaidSourceBounds(source)
    if (boundError) {
      setResult({ error: boundError })
      return () => {
        live = false
      }
    }

    void loadMermaid()
      .then((mermaid) => {
        if (!live || gen !== generationRef.current) return null
        mermaid.initialize({
          startOnLoad: false,
          securityLevel: 'strict',
          suppressErrorRendering: true,
          htmlLabels: false,
          flowchart: { htmlLabels: false },
          maxEdges: MERMAID_VIEWER_LIMITS.maxEdges,
          maxTextSize: MERMAID_VIEWER_LIMITS.maxSourceLength,
          deterministicIds: false,
          deterministic: false,
          theme: theme === 'dark' ? 'dark' : 'default'
        })
        return mermaid.render(`nexgraph-mermaid-${++sequence}`, source, scratchArea())
      })
      .then(
        (rendered) => {
          if (!live || gen !== generationRef.current || !rendered) return
          setResult({ svg: rendered.svg })
        },
        (error: unknown) => {
          if (!live || gen !== generationRef.current) return
          const detail = formatMermaidError(error)
          setResult({ error: errorMsg(new Error(detail.shortMessage)) })
        }
      )

    return () => {
      live = false
      generationRef.current += 1
    }
  }, [source, theme])

  const closeLightbox = () => {
    setLightboxOpen(false)
    const restoreTarget = previousFocusRef.current ?? zoomButtonRef.current
    previousFocusRef.current = null
    restoreTarget?.focus?.()
  }

  useEscapeLayer(ESCAPE_PRIORITY.LIGHTBOX, lightboxOpen, closeLightbox)

  useEffect(() => {
    if (!lightboxOpen) return
    const unregisterShortcuts = registerActiveLocalShortcuts([
      { key: '=', title: tr('Phóng to sơ đồ trong Lightbox'), category: tr('Sơ đồ Mermaid'), scope: 'MermaidLightbox' },
      { key: '-', title: tr('Thu nhỏ sơ đồ trong Lightbox'), category: tr('Sơ đồ Mermaid'), scope: 'MermaidLightbox' },
      { key: '0', title: tr('Đặt lại 100% trong Lightbox'), category: tr('Sơ đồ Mermaid'), scope: 'MermaidLightbox' }
    ])
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('input, textarea, select, [contenteditable="true"], [data-keymap-recorder]')) return
      const stroke = eventToStroke(event)
      if (!stroke) return
      if (stroke === '=' || stroke === 'shift+=' || stroke === 'mod+=' || stroke === 'mod+shift+=') {
        event.preventDefault()
        event.stopPropagation()
        setLightboxZoom((z) => Math.min(3, Math.round((z + 0.25) * 100) / 100))
      } else if (stroke === '-' || stroke === 'mod+-') {
        event.preventDefault()
        event.stopPropagation()
        setLightboxZoom((z) => Math.max(0.5, Math.round((z - 0.25) * 100) / 100))
      } else if (stroke === '0' || stroke === 'mod+0') {
        event.preventDefault()
        event.stopPropagation()
        setLightboxZoom(1)
      }
    }
    window.addEventListener('keydown', onKeyDown, false)
    return () => {
      unregisterShortcuts()
      window.removeEventListener('keydown', onKeyDown, false)
    }
  }, [lightboxOpen])

  const handleDiagramClick = (event: MouseEvent<HTMLDivElement>) => {
    if (!onNodeSelect || !allowedSet) return
    const nodeId = resolveMermaidClickNodeId(event.target as Element | null, allowedSet)
    if (nodeId) onNodeSelect(nodeId)
  }

  const openLightbox = () => {
    previousFocusRef.current = (document.activeElement as HTMLElement | null) ?? zoomButtonRef.current
    setLightboxZoom(1)
    setLightboxOpen(true)
  }

  if (result.svg) {
    return (
      <div className="md-mermaid-wrap" data-layout-cached={validatedCache ? 'valid' : undefined}>
        {(allowLightbox || extraActions) && (
          <div className="md-mermaid-actions">
            {extraActions}
            {allowLightbox && (
              <button
                ref={zoomButtonRef}
                type="button"
                className="md-mermaid-zoom-btn"
                aria-label={tr('Phóng to sơ đồ')}
                onClick={openLightbox}
              >
                {tr('Phóng to')}
              </button>
            )}
          </div>
        )}
        <div
          className="md-mermaid"
          onClick={handleDiagramClick}
          // biome-ignore lint/security/noDangerouslySetInnerHtml: SVG do mermaid render với securityLevel 'strict' (đã sanitize bằng DOMPurify), không chèn HTML thô từ nguồn ngoài.
          dangerouslySetInnerHTML={{ __html: result.svg }}
        />
        {lightboxOpen && (
          <div
            role="dialog"
            aria-modal="true"
            aria-label={title ?? tr('Phóng to sơ đồ')}
            className="md-mermaid-lightbox"
          >
            <div className="md-mermaid-lightbox-bar">
              <button
                type="button"
                aria-label={tr('Thu nhỏ')}
                onClick={() => setLightboxZoom((z) => Math.max(0.5, Math.round((z - 0.25) * 100) / 100))}
              >
                -
              </button>
              <button
                type="button"
                aria-label={tr('Đặt lại 100%')}
                onClick={() => setLightboxZoom(1)}
              >
                100%
              </button>
              <button
                type="button"
                aria-label={tr('Phóng to')}
                onClick={() => setLightboxZoom((z) => Math.min(3, Math.round((z + 0.25) * 100) / 100))}
              >
                +
              </button>
              <button type="button" aria-label={tr('Đóng phóng to')} onClick={closeLightbox}>
                {tr('Đóng')}
              </button>
            </div>
            <div
              className="md-mermaid md-mermaid-lightbox-stage"
              style={{ transform: `scale(${lightboxZoom})`, transformOrigin: 'top center' }}
              onClick={handleDiagramClick}
              // biome-ignore lint/security/noDangerouslySetInnerHtml: SVG đã được Mermaid render với securityLevel 'strict'.
              dangerouslySetInnerHTML={{ __html: result.svg }}
            />
          </div>
        )}
      </div>
    )
  }

  if (!result.error) {
    return (
      <div className="md-mermaid-wrap">
        {extraActions && <div className="md-mermaid-actions">{extraActions}</div>}
        <p role="status" className="muted md-mermaid-loading">
          {tr('Đang dựng sơ đồ…')}
        </p>
      </div>
    )
  }

  return (
    <div className="md-mermaid-error-wrap">
      {extraActions && <div className="md-mermaid-actions">{extraActions}</div>}
      <p role="alert" className="md-mermaid-error" style={{ overflowWrap: 'anywhere', maxWidth: '100%' }}>
        {tr('Không vẽ được sơ đồ: {error}', { error: msgText(result.error) })}
      </p>
      {editable && onChange ? (
        <textarea
          aria-label={tr('Mã nguồn sơ đồ Mermaid')}
          className="md-mermaid-source-editor mono"
          value={code}
          onChange={(e) => onChange(e.currentTarget.value)}
        />
      ) : children !== undefined ? (
        <pre>{children}</pre>
      ) : (
        <pre className="md-mermaid-raw">{code}</pre>
      )}
    </div>
  )
}
