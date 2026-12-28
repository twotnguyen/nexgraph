import type { AskResult, AstSearchMatch, AstSearchResult, GraphEdge, GraphNode, NodeKind } from '@nexgraph/contracts/graph-types'
import type {
  SemanticExplorePageResult,
  SemanticSavedSlice,
  SemanticSearchCursor,
  SemanticSearchMode,
  SemanticSearchStatus
} from '@nexgraph/contracts/semantic-search-types'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { tr, vi } from '../../i18n/strings'
import { eventToStroke, isMacPlatform } from '../../shared/lib/commands'
import { errorMsg } from '../../shared/lib/errorText'
import { shortPath } from '../../shared/lib/formatPath'
import { formatNumber } from '../../shared/lib/locale'
import { type Message, msg, msgText } from '../../shared/lib/messages'
import { useDebounced } from '../../shared/lib/useDebounced'
import { registerActiveLocalShortcuts, type LocalShortcutMeta } from '../../shared/lib/viewShortcuts'
import { kindLabel, kindStyle } from '../graph/kindStyle'
import { isVirtualSource } from '../graph/virtualSource'
import { buildAstPatternFromSelection } from './astPatternBuilder'
import { type CrossCheckData, type ExplainedSearchHit, fetchCrossCheck, type SearchExplainDetail } from './crossCheck'
import {
  detectSnapshotDrift,
  type LockedSliceState,
  SavedSliceControls,
  type SlicePaginationInfo,
  type SliceSnapshotLock
} from './SavedSliceControls'
import './search-panel.css'

interface Props {
  projectId: string
  revision?: number
  /** Dấu quyền SourcePolicy hiện tại (tuỳ chọn, phục vụ khoá lát cắt G024 D09). */
  policyDigest?: string
  /** Dấu fingerprint chỉ mục ngữ nghĩa hiện tại (tuỳ chọn, phục vụ khoá lát cắt G024 D09). */
  indexFingerprint?: string
  /** Chế độ mặc định khi mở bảng (dùng cho lệnh Hỏi đồ thị từ bảng lệnh). */
  initialMode?: 'symbol' | 'ask' | 'ast'
  /** Tăng số này để ép chuyển sang `initialMode` ngay cả khi bảng đang mở. */
  modeRequest?: number
  onOpen: (node: GraphNode) => void
  /** Khi có: bấm kết quả "Tìm symbol" mở tệp:dòng trong editor; graph vẫn mở được bằng nút phụ. */
  onOpenCode?: (file: string, line?: number, column?: number) => void
  /** Khi có: bật chế độ "Hỏi graph", bấm "Xem trên graph" vẽ vùng con trả về. */
  onShowSubgraph?: (g: { nodes: GraphNode[]; edges: GraphEdge[] }) => void
  onOpenFlow?: (flowId: number) => void
}

type SemanticExploreParams = {
  query: string
  mode: SemanticSearchMode
  scope?: string
  kinds?: NodeKind[]
  page_size?: number
  cursor?: string | SemanticSearchCursor | null
  snapshot?: {
    revision?: string | null
    policy?: string | null
    policy_digest?: string | null
    index_fingerprint?: string | null
  }
  compact_tree?: boolean
  hide_utilities?: boolean
}

type ExploreResponsePayload = SemanticExplorePageResult<ExplainedSearchHit> & {
  revision?: string | null
  policy_digest?: string | null
  index_fingerprint?: string | null
  snapshot?: string | null
}

function buildExploreOutboundSnapshot(snap: SliceSnapshotLock | null | undefined): Record<string, string | null> | undefined {
  if (!snap) return undefined
  const fp = typeof snap.index_fingerprint === 'string' && snap.index_fingerprint.trim() ? snap.index_fingerprint.trim() : null
  const pol = typeof snap.policy === 'string' && snap.policy.trim() ? snap.policy.trim() : null
  const rawRev = typeof snap.revision === 'string' && snap.revision.trim() ? snap.revision.trim() : null
  const rev = rawRev && (fp || pol || rawRev !== '0') ? rawRev : null
  if (!fp && !pol && !rev) return undefined
  return {
    revision: rev,
    policy: pol,
    policy_digest: pol,
    index_fingerprint: fp
  }
}

type OptionalSemanticSliceApi = {
  explore?: (projectId: string, params: SemanticExploreParams) => Promise<SemanticExplorePageResult<ExplainedSearchHit>>
  listSlices?: (projectId: string) => Promise<SemanticSavedSlice[]>
  saveSlice?: (projectId: string, slice: Omit<SemanticSavedSlice, 'id' | 'created_at'> & { id?: string }) => Promise<SemanticSavedSlice>
  deleteSlice?: (projectId: string, sliceId: string) => Promise<void>
}

const SLICE_STORAGE_PREFIX = 'nexgraph:saved-slices:'
const MAX_LOCAL_SLICES = 20

function loadLocalSlices(projectId: string): SemanticSavedSlice[] {
  try {
    const raw = window.localStorage?.getItem(`${SLICE_STORAGE_PREFIX}${projectId}`)
    if (!raw) return []
    const parsed = JSON.parse(raw) as unknown
    return Array.isArray(parsed) ? (parsed as SemanticSavedSlice[]).slice(0, MAX_LOCAL_SLICES) : []
  } catch {
    return []
  }
}

function saveLocalSlices(projectId: string, slices: SemanticSavedSlice[]): void {
  try {
    window.localStorage?.setItem(`${SLICE_STORAGE_PREFIX}${projectId}`, JSON.stringify(slices.slice(0, MAX_LOCAL_SLICES)))
  } catch {
    /* Bỏ qua nếu môi trường chặn localStorage */
  }
}

function isUtilityHit(hit: ExplainedSearchHit): boolean {
  if (hit.node.is_test || hit.node.kind === 'test') return true
  const file = (hit.node.file ?? '').toLowerCase()
  return /(?:^|\/)(?:utils?|helpers?|common|shared|fixtures?|mocks?|__tests__)\//.test(file)
}

function sortHitsDeterministic(items: ExplainedSearchHit[]): ExplainedSearchHit[] {
  return [...items].sort((a, b) => {
    if (b.score !== a.score) return b.score - a.score
    return a.node.id.localeCompare(b.node.id)
  })
}

function buildCompactTreeGroups(
  items: ExplainedSearchHit[]
): Array<{ file: string; hits: ExplainedSearchHit[] }> {
  const byFile = new Map<string, ExplainedSearchHit[]>()
  for (const hit of items) {
    const key = hit.node.file ?? '(ngoài tệp)'
    const bucket = byFile.get(key)
    if (bucket) bucket.push(hit)
    else byFile.set(key, [hit])
  }
  return [...byFile.entries()].map(([file, hits]) => ({ file, hits }))
}

function getExploreFn(): OptionalSemanticSliceApi['explore'] | undefined {
  const sem = window.nexgraph?.semanticSearch as OptionalSemanticSliceApi | undefined
  if (typeof sem?.explore === 'function') return sem.explore
  const gr = window.nexgraph?.graph as OptionalSemanticSliceApi | undefined
  if (typeof gr?.explore === 'function') return gr.explore
  return undefined
}

const DEBOUNCE_MS = 200
const LIMIT = 30
const FILTER_KINDS: readonly NodeKind[] = ['function', 'method', 'class', 'file', 'document', 'concept', 'test', 'route', 'table']
const DEFAULT_ASK_MODE = 'bfs' as const
const DEFAULT_ASK_DEPTH = 2
const DEFAULT_ASK_BUDGET = 2000
const ASK_BUDGET_OPTIONS = [500, 1000, 2000, 4000, 8000] as const
const AST_LANGS = ['', 'python', 'typescript', 'tsx', 'javascript', 'jsx', 'dart', 'go', 'rust', 'java', 'csharp'] as const
const SEARCH_PANEL_LOCAL_SHORTCUTS: readonly LocalShortcutMeta[] = [
  { key: { win: 'alt+m', mac: 'ctrl+alt+m' }, title: 'Đổi vòng chế độ tìm kiếm (Từ khoá → Ngữ nghĩa → Kết hợp)', category: 'Tìm kiếm', scope: 'SearchPanel' },
  { key: { win: 'alt+[', mac: 'ctrl+alt+[' }, title: 'Trang lát cắt kết quả trước', category: 'Tìm kiếm', scope: 'SearchPanel' },
  { key: { win: 'alt+]', mac: 'ctrl+alt+]' }, title: 'Trang lát cắt kết quả sau', category: 'Tìm kiếm', scope: 'SearchPanel' }
]

type ExtendedAstMatch = AstSearchMatch & {
  captures?: Record<string, string | string[]>
  context_before?: { line: number; text: string }[]
  context_after?: { line: number; text: string }[]
}

function ExplainBox({ explain, score }: { explain?: SearchExplainDetail; score: number }) {
  if (!explain) {
    return (
      <div className="search-explain-box" data-testid="search-explain-box">
        <span className="muted">{tr('Điểm xếp hạng: {score}', { score: score.toFixed(4) })}</span>
      </div>
    )
  }
  const rankEntries = Object.entries(explain.ranks ?? {})
  return (
    <div className="search-explain-box" data-testid="search-explain-box">
      <div className="search-explain-pills">
        {rankEntries.map(([src, rank]) => {
          const contrib = explain.contributions?.[src]
          return (
            <span key={src} className="search-explain-pill">
              {src} #{rank}{contrib !== undefined ? ` (+${contrib.toFixed(6)})` : ''}
            </span>
          )
        })}
        {!explain.vector_enabled && (
          <span className="search-explain-pill muted">{tr('Vector: tắt')}</span>
        )}
        {typeof explain.compound_boost === 'number' && explain.compound_boost > 0 && (
          <span className="search-explain-pill">{tr('Khớp cụm +{val}', { val: explain.compound_boost.toFixed(4) })}</span>
        )}
        {typeof explain.hub_penalty === 'number' && explain.hub_penalty > 0 && (
          <span className="search-explain-pill">
            {tr('Giảm hub -{val} (bậc {deg})', { val: explain.hub_penalty.toFixed(4), deg: explain.hub_degree ?? 0 })}
          </span>
        )}
      </div>
      {explain.tie_breaker && (
        <span className="muted">{tr('Hoà điểm: ID tăng dần ({id})', { id: explain.tie_breaker.id })}</span>
      )}
    </div>
  )
}

function NodeButton({
  node,
  score,
  explain,
  showExplain,
  showFullName = false,
  onOpen,
  onOpenCode,
  onCrossCheck
}: {
  node: GraphNode
  score: number
  explain?: SearchExplainDetail
  showExplain: boolean
  showFullName?: boolean
  onOpen: (n: GraphNode) => void
  onOpenCode?: Props['onOpenCode']
  onCrossCheck?: (n: GraphNode) => void
}) {
  const source = node.file && (node.line_start ? `${node.file}:${node.line_start}` : node.file)
  const displaySource = node.file && (
    showFullName
      ? source
      : (node.line_start ? `${shortPath(node.file, 32)}:${node.line_start}` : shortPath(node.file, 36))
  )
  const displayLabel = showFullName ? (node.qualified_name || node.label) : node.label
  const file = node.file
  // Cột 1 để con trỏ đặt đúng dòng của symbol, không chỉ cuộn tới đó.
  // Nguồn ảo rơi về chọn trên graph như trước (review-50 M1).
  const openCode = onOpenCode && file && !isVirtualSource(file)
    ? () => onOpenCode(file, node.line_start ?? undefined, 1) : null
  return (
    <div className="search-hit">
      <button type="button" className="entry" style={{ minWidth: 0, maxWidth: '100%' }} onClick={openCode ?? (() => onOpen(node))}>
        <b>{displayLabel}</b>
        <span className="kind" style={{ color: kindStyle(node.kind).color }}>{kindLabel(node.kind)}</span>
        {source && (
          <span
            className="mono muted"
            title={source}
            style={{
              display: 'block',
              overflow: 'hidden',
              textOverflow: 'ellipsis',
              whiteSpace: 'nowrap',
              maxWidth: '100%'
            }}
          >
            {displaySource}
          </span>
        )}
      </button>
      {(openCode || onCrossCheck) && (
        <div className="search-hit-actions">
          {openCode && (
            <button type="button" className="link" onClick={() => onOpen(node)}>{vi.search.showOnGraph}</button>
          )}
          {onCrossCheck && (
            <button type="button" className="link" onClick={() => onCrossCheck(node)}>{tr('Đối chiếu mã')}</button>
          )}
        </div>
      )}
      {(showExplain || explain) && <ExplainBox explain={explain} score={score} />}
    </div>
  )
}

function CrossCheckCard({
  data,
  loading,
  error,
  onClose,
  onOpenCode
}: {
  data: CrossCheckData | null
  loading: boolean
  error: Message | null
  onClose: () => void
  onOpenCode?: Props['onOpenCode']
}) {
  return (
    <section className="cross-check-card" aria-label={tr('Đối chiếu văn bản và đồ thị')}>
      <div className="cross-check-header">
        <strong>{data ? tr('Đối chiếu: {name}', { name: data.target.label }) : tr('Đối chiếu văn bản và đồ thị')}</strong>
        <button type="button" className="link" onClick={onClose}>{tr('Đóng')}</button>
      </div>
      {loading && <p role="status" className="muted small">{tr('Đang đối chiếu văn bản với đồ thị…')}</p>}
      {error && <p role="alert" className="error">{msgText(error)}</p>}
      {data && !loading && (
        <>
          <div className="cross-check-metrics">
            <span className="cross-check-badge">{tr('Graph CALLS: {n}', { n: data.graph_caller_count })}</span>
            <span className="cross-check-badge">{tr('Text-only: {n}', { n: data.text_only.length })}</span>
            <span className="cross-check-badge">{tr('Chưa phân giải: {n}', { n: data.unresolved.length })}</span>
            <span className="cross-check-badge">{tr('Bí danh: {n}', { n: data.aliases.length })}</span>
            <span className="cross-check-badge">{tr('Comment/Chuỗi: {n} (không tính caller)', { n: data.non_caller_count })}</span>
            <span className="cross-check-badge">{tr('Cấu hình (chỉ tên key): {n}', { n: data.config.length })}</span>
          </div>

          {data.graph_calls.length > 0 && (
            <div className="cross-check-section">
              <span className="muted">{tr('Caller đồ thị (CALLS)')}</span>
              <ul className="cross-check-list">
                {data.graph_calls.map((c, idx) => (
                  <li key={`${c.file ?? 'n'}:${c.line ?? idx}`}>
                    <button
                      type="button"
                      className="cross-check-item"
                      disabled={!onOpenCode || !c.file}
                      onClick={() => c.file && onOpenCode?.(c.file, c.line ?? undefined, 1)}
                    >
                      <b>{c.caller?.label ?? c.file ?? 'CALLS'}</b>
                      {c.file && <span className="mono muted">{c.file}{c.line ? `:${c.line}` : ''}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {data.text_only.length > 0 && (
            <div className="cross-check-section">
              <span className="muted">{tr('Chỉ thấy trong mã (Text-only)')}</span>
              <ul className="cross-check-list">
                {data.text_only.map((item, idx) => (
                  <li key={`${item.file ?? 't'}:${item.line ?? idx}`}>
                    <button
                      type="button"
                      className="cross-check-item"
                      disabled={!onOpenCode || !item.file}
                      onClick={() => item.file && onOpenCode?.(item.file, item.line ?? undefined, 1)}
                    >
                      <span className="mono">
                        {item.file}:{item.line}{' '}
                        {(() => {
                          const enc = typeof item.enclosing === 'string' ? item.enclosing : item.enclosing?.name ?? ''
                          return enc ? `· ${enc}` : ''
                        })()}
                      </span>
                      {item.text && <span className="mono muted">{item.text}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {data.unresolved.length > 0 && (
            <div className="cross-check-section">
              <span className="muted">{tr('Tham chiếu chưa phân giải')}</span>
              <ul className="cross-check-list">
                {data.unresolved.map((item, idx) => (
                  <li key={`${item.file ?? 'u'}:${item.line ?? idx}`}>
                    <button
                      type="button"
                      className="cross-check-item"
                      disabled={!onOpenCode || !item.file}
                      onClick={() => item.file && onOpenCode?.(item.file, item.line ?? undefined, 1)}
                    >
                      <span className="mono">{item.ref_name ?? item.caller_label} ({item.status ?? 'unresolved'})</span>
                      {item.file && <span className="mono muted">{item.file}:{item.line}</span>}
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {(data.comments.length > 0 || data.strings.length > 0) && (
            <div className="cross-check-section">
              <span className="muted">{tr('Comment và chuỗi (không tính là caller)')}</span>
              <ul className="cross-check-list">
                {[...data.comments.map((c) => ({ ...c, kindLabel: 'comment' })), ...data.strings.map((s) => ({ ...s, kindLabel: 'string' }))].map((item, idx) => (
                  <li key={`${item.kindLabel}:${item.file ?? 'c'}:${item.line ?? idx}`}>
                    <div className="cross-check-item">
                      <span className="mono">[{item.kindLabel}] {item.file}:{item.line}</span>
                      {item.text && <span className="mono muted">{item.text}</span>}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}

          {data.config.length > 0 && (
            <div className="cross-check-section">
              <span className="muted">{tr('Tệp cấu hình (chỉ tên key được phép)')}</span>
              <ul className="cross-check-list">
                {data.config.map((item, idx) => (
                  <li key={`${item.file ?? 'cfg'}:${item.line ?? idx}`}>
                    <button
                      type="button"
                      className="cross-check-item"
                      disabled={!onOpenCode || !item.file}
                      onClick={() => item.file && onOpenCode?.(item.file, item.line ?? undefined, 1)}
                    >
                      <span className="mono">{item.key ?? '(config_key)'} · {tr('đã che giá trị')}</span>
                      <span className="mono muted">{item.file}:{item.line}</span>
                    </button>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </>
      )}
    </section>
  )
}

type SymbolResponse = {
  projectId: string
  query: string
  kindsKey: string
  mode: SemanticSearchMode
  explain: boolean
  revision: number
  hits: ExplainedSearchHit[] | null
  error: Message | null
}

type SlicePageEntry = {
  hits: ExplainedSearchHit[]
  cursor: SemanticSearchCursor | null
  nextCursor: string | null
  skippedCount: number
  hasMore: boolean
}

function SymbolSearch({ projectId, revision = 0, policyDigest, indexFingerprint, onOpen, onOpenCode }: Props) {
  const [text, setText] = useState('')
  const [selectedKinds, setSelectedKinds] = useState<NodeKind[]>([])
  const [searchMode, setSearchMode] = useState<SemanticSearchMode>('keyword')
  const [showExplain, setShowExplain] = useState(false)
  const [semantic, setSemantic] = useState<SemanticSearchStatus | null>(null)
  const draft = text.trim()
  const query = useDebounced(draft, DEBOUNCE_MS)
  const kindsKey = selectedKinds.join(',')
  const [response, setResponse] = useState<SymbolResponse | null>(null)
  const [retry, setRetry] = useState(0)

  const [sliceScope, setSliceScope] = useState<string>('all')
  const [pageSize, setPageSize] = useState<number>(LIMIT)
  const [compactTree, setCompactTree] = useState(false)
  const [hideUtilities, setHideUtilities] = useState(false)
  const [showFullNames, setShowFullNames] = useState(false)
  const [lockedSlice, setLockedSlice] = useState<LockedSliceState | null>(null)
  const [pageHistory, setPageHistory] = useState<SlicePageEntry[]>([])
  const [currentPageIndex, setCurrentPageIndex] = useState(0)
  const [sliceBusy, setSliceBusy] = useState(false)
  const [sliceError, setSliceError] = useState<Message | null>(null)
  const [staleReason, setStaleReason] = useState<Message | null>(null)
  const [sliceActionError, setSliceActionError] = useState<Message | null>(null)
  const [savedSlices, setSavedSlices] = useState<SemanticSavedSlice[]>([])
  const [previousRunDiff, setPreviousRunDiff] = useState<{ added: number; removed: number } | null>(null)
  const previousRunIdsRef = useRef<Set<string> | null>(null)
  const seenSliceIdsRef = useRef<Set<string>>(new Set())
  const sliceSeqRef = useRef(0)

  const [crossTargetId, setCrossTargetId] = useState<string | null>(null)
  const [crossData, setCrossData] = useState<CrossCheckData | null>(null)
  const [crossBusy, setCrossBusy] = useState(false)
  const [crossError, setCrossError] = useState<Message | null>(null)
  const crossSeq = useRef(0)
  const searchInputRef = useRef<HTMLInputElement>(null)

  const indexMeta = semantic?.index as (SemanticSearchStatus['index'] & {
    policy_digest?: string | null
    revision?: string | number | null
  }) | undefined
  const snapRevision = indexMeta?.revision !== undefined && indexMeta?.revision !== null
    ? String(indexMeta.revision)
    : String(revision)
  const snapPolicy = policyDigest ?? indexMeta?.policy_digest ?? null
  const snapFingerprint = indexFingerprint ?? indexMeta?.index_fingerprint ?? null
  const currentSnapshot = useMemo<SliceSnapshotLock>(() => ({
    revision: snapRevision,
    policy: snapPolicy,
    index_fingerprint: snapFingerprint
  }), [snapRevision, snapPolicy, snapFingerprint])

  const semanticReady = !!semantic?.available
  const isSliceLocked = lockedSlice !== null
  const activeLockedEntry = isSliceLocked ? (pageHistory[currentPageIndex] ?? null) : null
  const shown = !isSliceLocked && response?.query === draft && response.kindsKey === kindsKey && response.mode === searchMode
    && response.explain === showExplain && response.projectId === projectId && response.revision === revision ? response : null
  const rawHits = isSliceLocked ? (activeLockedEntry?.hits ?? null) : shown?.hits
  const hits = rawHits
    ? (hideUtilities ? rawHits.filter((item) => !isUtilityHit(item)) : rawHits)
    : null
  const error = isSliceLocked ? sliceError : shown?.error
  const loading = isSliceLocked ? sliceBusy : (!!draft && !shown)

  useEffect(() => {
    let alive = true
    const load = (): void => {
      window.nexgraph.semanticSearch.status(projectId)
        .then((status) => { if (alive) setSemantic(status) })
        .catch(() => { if (alive) setSemantic(null) })
    }
    load()
    const off = window.nexgraph.semanticSearch.onChanged((pid) => { if (pid === projectId) load() })
    return () => { alive = false; off() }
  }, [projectId])

  useEffect(() => {
    let alive = true
    const sliceApi = window.nexgraph?.semanticSearch as OptionalSemanticSliceApi | undefined
    if (typeof sliceApi?.listSlices === 'function') {
      sliceApi.listSlices(projectId)
        .then((items) => { if (alive && Array.isArray(items)) setSavedSlices(items) })
        .catch(() => { if (alive) setSavedSlices(loadLocalSlices(projectId)) })
    } else {
      setSavedSlices(loadLocalSlices(projectId))
    }
    return () => { alive = false }
  }, [projectId])

  useEffect(() => {
    if (!semanticReady && searchMode !== 'keyword') setSearchMode('keyword')
  }, [semanticReady, searchMode])

  const semanticPolling = Boolean(
    semantic &&
    (semantic.download?.state === 'downloading' || semantic.index?.state === 'running')
  )
  useEffect(() => {
    if (!semanticPolling) return
    const timer = setInterval(() => {
      window.nexgraph.semanticSearch.status(projectId).then(setSemantic).catch(() => {})
    }, 1000)
    return () => clearInterval(timer)
  }, [projectId, semanticPolling])

  useEffect(() => {
    void projectId
    void revision
    crossSeq.current++
    setCrossTargetId(null)
    setCrossData(null)
    setCrossBusy(false)
    setCrossError(null)
  }, [projectId, revision])

  useEffect(() => {
    void projectId
    sliceSeqRef.current++
    setLockedSlice(null)
    setPageHistory([])
    setCurrentPageIndex(0)
    setSliceBusy(false)
    setSliceError(null)
    setStaleReason(null)
    setSliceActionError(null)
    setPreviousRunDiff(null)
    previousRunIdsRef.current = null
    seenSliceIdsRef.current = new Set()
  }, [projectId])

  useEffect(() => {
    if (!lockedSlice) return
    const drift = detectSnapshotDrift(lockedSlice.snapshot, currentSnapshot)
    if (drift) {
      setStaleReason(drift)
      return
    }
    if (
      draft !== lockedSlice.query ||
      searchMode !== lockedSlice.mode ||
      sliceScope !== lockedSlice.scope ||
      kindsKey !== lockedSlice.kindsKey
    ) {
      setStaleReason(msg('Tham số tìm kiếm đã thay đổi so với lát cắt đang khoá — hãy chạy lại truy vấn mới hoặc mở khoá lát cắt.'))
    }
  }, [
    lockedSlice,
    currentSnapshot,
    draft,
    searchMode,
    sliceScope,
    kindsKey
  ])

  const toggleKind = (kind: NodeKind) => {
    setSelectedKinds((prev) => (prev.includes(kind) ? prev.filter((item) => item !== kind) : [...prev, kind]))
  }

  const runCrossCheck = (node: GraphNode) => {
    const seq = ++crossSeq.current
    setCrossTargetId(node.id)
    setCrossBusy(true)
    setCrossError(null)
    fetchCrossCheck(projectId, node)
      .then((res) => {
        if (crossSeq.current === seq) setCrossData(res)
      })
      .catch((err: unknown) => {
        if (crossSeq.current === seq) {
          setCrossData(null)
          setCrossError(errorMsg(err))
        }
      })
      .finally(() => {
        if (crossSeq.current === seq) setCrossBusy(false)
      })
  }

  useEffect(() => {
    if (isSliceLocked) return
    void retry
    let alive = true
    setResponse(null)
    if (!query) {
      return
    }
    const kinds = kindsKey ? kindsKey.split(',') : undefined
    const opts: { limit: number; kinds?: NodeKind[]; mode?: SemanticSearchMode; explain?: boolean } = { limit: LIMIT }
    if (kinds) opts.kinds = selectedKinds
    if (searchMode !== 'keyword') opts.mode = searchMode
    if (showExplain) opts.explain = true
    window.nexgraph.graph
      .search(projectId, query, opts)
      .then((r) => alive && setResponse({
        projectId, query, kindsKey, mode: searchMode, explain: showExplain, revision,
        hits: r as ExplainedSearchHit[], error: null
      }))
      .catch((err: unknown) => {
        if (alive) {
          setResponse({
            projectId, query, kindsKey, mode: searchMode, explain: showExplain, revision,
            hits: null, error: errorMsg(err)
          })
        }
      })
    return () => { alive = false }
  }, [isSliceLocked, projectId, query, kindsKey, retry, revision, searchMode, selectedKinds, showExplain])

  const executeExplorePage = useCallback(async (params: {
    sliceQuery: string
    sliceMode: SemanticSearchMode
    scope: string
    kinds: NodeKind[]
    kindsStr: string
    size: number
    snap: SliceSnapshotLock
    cursorSnap?: SliceSnapshotLock | null
    cursor: string | SemanticSearchCursor | null
    isFirstPage: boolean
    compact: boolean
    hideUtils: boolean
    trackDiffFromPrevious?: boolean
  }) => {
    const seq = ++sliceSeqRef.current
    setSliceBusy(true)
    setSliceError(null)
    setSliceActionError(null)
    if (params.isFirstPage) {
      setStaleReason(null)
      seenSliceIdsRef.current = new Set()
    }
    const exploreFn = getExploreFn()
    try {
      let pageItems: ExplainedSearchHit[] = []
      let nextCursorObj: SemanticSearchCursor | null = null
      let nextCursorToken: string | null = null
      let hasMore = false
      let skippedCount = 0
      let resolvedCursorSnap: SliceSnapshotLock | null = params.cursorSnap ?? null

      if (exploreFn) {
        const outboundSnapshot = buildExploreOutboundSnapshot(params.cursorSnap ?? params.snap)
        const res = (await exploreFn(projectId, {
          query: params.sliceQuery,
          mode: params.sliceMode,
          scope: params.scope,
          ...(params.kinds.length > 0 ? { kinds: params.kinds } : {}),
          page_size: params.size,
          cursor: params.cursor,
          ...(outboundSnapshot ? { snapshot: outboundSnapshot } : {}),
          compact_tree: params.compact,
          hide_utilities: params.hideUtils
        })) as ExploreResponsePayload
        if (sliceSeqRef.current !== seq) return
        if (res.stale_index_required) {
          setStaleReason(
            res.stale_reason?.trim()
              || msg('Chỉ mục hoặc quyền SourcePolicy đã thay đổi giữa các trang — yêu cầu chạy lại truy vấn mới.')
          )
          setLockedSlice((prev) => (prev ? { ...prev, cursor: null, nextCursor: null } : prev))
          return
        }
        const rawItems = Array.isArray(res.items) ? res.items : []
        pageItems = rawItems.filter((item) => {
          if (seenSliceIdsRef.current.has(item.node.id)) return false
          seenSliceIdsRef.current.add(item.node.id)
          return true
        })
        nextCursorObj = res.cursor ?? null
        nextCursorToken = res.next_cursor ?? res.cursor?.token ?? null
        hasMore = Boolean(res.has_more && (nextCursorToken || nextCursorObj))
        skippedCount = typeof res.skipped_count === 'number' ? res.skipped_count : 0
        const serverRev = res.cursor?.revision ?? res.revision ?? null
        const serverPol = res.cursor?.policy_digest ?? res.policy_digest ?? null
        const serverFp = res.cursor?.index_fingerprint ?? res.index_fingerprint ?? null
        if (serverRev || serverPol || serverFp) {
          resolvedCursorSnap = {
            revision: serverRev ?? resolvedCursorSnap?.revision ?? null,
            policy: serverPol ?? resolvedCursorSnap?.policy ?? null,
            index_fingerprint: serverFp ?? resolvedCursorSnap?.index_fingerprint ?? null
          }
        }
      } else {
        const offset = typeof params.cursor === 'object' && params.cursor
          ? params.cursor.offset
          : (typeof params.cursor === 'string' && params.cursor.startsWith('local:')
            ? Number.parseInt(params.cursor.split(':')[1] ?? '0', 10) || 0
            : 0)
        const raw = (await window.nexgraph.graph.search(projectId, params.sliceQuery, {
          limit: Math.max(params.size * 5, 100),
          ...(params.kinds.length > 0 ? { kinds: params.kinds } : {}),
          ...(params.sliceMode !== 'keyword' ? { mode: params.sliceMode } : {}),
          ...(showExplain ? { explain: true } : {})
        })) as ExplainedSearchHit[]
        if (sliceSeqRef.current !== seq) return
        const ordered = sortHitsDeterministic(raw)
        const filtered = params.hideUtils ? ordered.filter((h) => !isUtilityHit(h)) : ordered
        const slice = filtered.slice(offset, offset + params.size)
        pageItems = slice.filter((item) => {
          if (seenSliceIdsRef.current.has(item.node.id)) return false
          seenSliceIdsRef.current.add(item.node.id)
          return true
        })
        const nextOffset = offset + slice.length
        hasMore = nextOffset < filtered.length
        nextCursorToken = hasMore ? `local:${nextOffset}:${params.size}` : null
        nextCursorObj = hasMore
          ? {
              token: nextCursorToken ?? `local:${nextOffset}:${params.size}`,
              revision: params.snap.revision,
              policy_digest: params.snap.policy ?? '',
              index_fingerprint: params.snap.index_fingerprint ?? '',
              scope: params.scope,
              mode: params.sliceMode,
              page_size: params.size,
              offset: nextOffset,
              tie_breaker_id: pageItems[pageItems.length - 1]?.node.id ?? null
            }
          : null
        skippedCount = raw.length - filtered.length
      }

      if (params.isFirstPage && params.trackDiffFromPrevious && previousRunIdsRef.current) {
        const nextSet = new Set(pageItems.map((it) => it.node.id))
        const prevSet = previousRunIdsRef.current
        let added = 0
        let removed = 0
        for (const id of nextSet) if (!prevSet.has(id)) added++
        for (const id of prevSet) if (!nextSet.has(id)) removed++
        setPreviousRunDiff({ added, removed })
      } else if (params.isFirstPage) {
        setPreviousRunDiff(null)
      }
      if (params.isFirstPage) {
        previousRunIdsRef.current = new Set(pageItems.map((it) => it.node.id))
      }

      const entry: SlicePageEntry = {
        hits: pageItems,
        cursor: nextCursorObj,
        nextCursor: nextCursorToken,
        skippedCount,
        hasMore
      }

      setLockedSlice({
        query: params.sliceQuery,
        mode: params.sliceMode,
        scope: params.scope,
        kindsKey: params.kindsStr,
        pageSize: params.size,
        snapshot: params.snap,
        cursorSnapshot: resolvedCursorSnap,
        cursor: nextCursorObj,
        nextCursor: nextCursorToken
      })

      if (params.isFirstPage) {
        setPageHistory([entry])
        setCurrentPageIndex(0)
      } else {
        setPageHistory((prev) => {
          const next = [...prev.slice(0, currentPageIndex + 1), entry]
          setCurrentPageIndex(next.length - 1)
          return next
        })
      }
    } catch (err: unknown) {
      if (sliceSeqRef.current !== seq) return
      const errCode = (err as { code?: string } | null)?.code ?? ''
      const errMessage = msgText(errorMsg(err))
      if (
        errCode === 'stale_index' ||
        errCode === 'stale_cursor' ||
        errCode === 'policy_changed' ||
        errCode === 'revision_mismatch' ||
        /stale|cursor|chỉ mục|quyền/i.test(errMessage)
      ) {
        setStaleReason(errMessage)
        setLockedSlice((prev) => (prev ? { ...prev, cursor: null, nextCursor: null } : prev))
      } else {
        setSliceError(errorMsg(err))
      }
    } finally {
      if (sliceSeqRef.current === seq) setSliceBusy(false)
    }
  }, [projectId, currentPageIndex, showExplain])

  const lockCurrentSlice = () => {
    if (!draft) return
    void executeExplorePage({
      sliceQuery: draft,
      sliceMode: searchMode,
      scope: sliceScope,
      kinds: selectedKinds,
      kindsStr: kindsKey,
      size: pageSize,
      snap: currentSnapshot,
      cursor: null,
      isFirstPage: true,
      compact: compactTree,
      hideUtils: hideUtilities
    })
  }

  const unlockSlice = () => {
    sliceSeqRef.current++
    setLockedSlice(null)
    setPageHistory([])
    setCurrentPageIndex(0)
    setStaleReason(null)
    setSliceError(null)
    setPreviousRunDiff(null)
    seenSliceIdsRef.current = new Set()
  }

  const rerunSlice = () => {
    if (!draft) return
    void executeExplorePage({
      sliceQuery: draft,
      sliceMode: searchMode,
      scope: sliceScope,
      kinds: selectedKinds,
      kindsStr: kindsKey,
      size: pageSize,
      snap: currentSnapshot,
      cursor: null,
      isFirstPage: true,
      compact: compactTree,
      hideUtils: hideUtilities,
      trackDiffFromPrevious: true
    })
  }

  const goToPrevPage = () => {
    if (currentPageIndex <= 0) return
    const targetIdx = currentPageIndex - 1
    const prevEntry = pageHistory[targetIdx]
    if (!prevEntry) return
    setCurrentPageIndex(targetIdx)
    setLockedSlice((prev) => (prev ? { ...prev, cursor: prevEntry.cursor, nextCursor: prevEntry.nextCursor } : prev))
  }

  const goToNextPage = () => {
    if (!lockedSlice || sliceBusy) return
    const drift = detectSnapshotDrift(lockedSlice.snapshot, currentSnapshot)
    if (drift) {
      setStaleReason(drift)
      return
    }
    const nextCursorParam = activeLockedEntry?.nextCursor ?? lockedSlice.nextCursor ?? lockedSlice.cursor
    if (!nextCursorParam) return
    if (currentPageIndex + 1 < pageHistory.length) {
      setCurrentPageIndex(currentPageIndex + 1)
      return
    }
    void executeExplorePage({
      sliceQuery: lockedSlice.query,
      sliceMode: lockedSlice.mode,
      scope: lockedSlice.scope,
      kinds: lockedSlice.kindsKey ? (lockedSlice.kindsKey.split(',') as NodeKind[]) : [],
      kindsStr: lockedSlice.kindsKey,
      size: lockedSlice.pageSize,
      snap: lockedSlice.snapshot,
      cursorSnap: lockedSlice.cursorSnapshot ?? null,
      cursor: nextCursorParam,
      isFirstPage: false,
      compact: compactTree,
      hideUtils: hideUtilities
    })
  }

  const handleSaveSlice = () => {
    if (!draft) return
    setSliceActionError(null)
    const snapFp = lockedSlice?.cursorSnapshot?.index_fingerprint ?? currentSnapshot.index_fingerprint ?? ''
    const payload: Omit<SemanticSavedSlice, 'id' | 'created_at'> = {
      project_id: projectId,
      query: draft,
      mode: searchMode,
      scope: sliceScope,
      index_fingerprint: snapFp,
      cursor: lockedSlice?.cursor ?? {
        token: activeLockedEntry?.nextCursor ?? 'page-1',
        revision: lockedSlice?.cursorSnapshot?.revision ?? currentSnapshot.revision,
        policy_digest: lockedSlice?.cursorSnapshot?.policy ?? currentSnapshot.policy ?? '',
        index_fingerprint: snapFp,
        scope: sliceScope,
        mode: searchMode,
        page_size: pageSize,
        offset: 0
      },
      compact_tree: compactTree
    }
    const sliceApi = window.nexgraph?.semanticSearch as OptionalSemanticSliceApi | undefined
    if (typeof sliceApi?.saveSlice === 'function') {
      void sliceApi.saveSlice(projectId, payload).then((saved) => {
        setSavedSlices((prev) => [saved, ...prev.filter((x) => x.id !== saved.id)].slice(0, MAX_LOCAL_SLICES))
      }).catch((err: unknown) => {
        setSliceActionError(msg('Không lưu được lát cắt: {error}', { error: errorMsg(err) }))
      })
      return
    }
    const localSaved: SemanticSavedSlice = {
      ...payload,
      id: `slice-${Date.now()}-${savedSlices.length + 1}`,
      created_at: Date.now()
    }
    const next = [localSaved, ...savedSlices.filter((x) => x.id !== localSaved.id)].slice(0, MAX_LOCAL_SLICES)
    setSavedSlices(next)
    saveLocalSlices(projectId, next)
  }

  const handleOpenSavedSlice = (slice: SemanticSavedSlice) => {
    setSliceActionError(null)
    setText(slice.query)
    setSearchMode(slice.mode)
    setSliceScope(slice.scope || 'all')
    setCompactTree(slice.compact_tree ?? false)
    const isLocalKeywordFallback = currentSnapshot.index_fingerprint === null && slice.index_fingerprint.startsWith('keyword:')
    const savedSnap: SliceSnapshotLock = {
      revision: isLocalKeywordFallback ? currentSnapshot.revision : (slice.cursor?.revision ?? currentSnapshot.revision),
      policy: isLocalKeywordFallback ? currentSnapshot.policy : (slice.cursor?.policy_digest || currentSnapshot.policy),
      index_fingerprint: isLocalKeywordFallback ? null : (slice.index_fingerprint || null)
    }
    const drift = detectSnapshotDrift(savedSnap, currentSnapshot)
    if (drift) {
      setLockedSlice({
        query: slice.query,
        mode: slice.mode,
        scope: slice.scope || 'all',
        kindsKey: '',
        pageSize: slice.cursor?.page_size ?? pageSize,
        snapshot: savedSnap,
        cursor: null,
        nextCursor: null
      })
      setPageHistory([])
      setCurrentPageIndex(0)
      setStaleReason(drift)
      return
    }
    void executeExplorePage({
      sliceQuery: slice.query,
      sliceMode: slice.mode,
      scope: slice.scope || 'all',
      kinds: [],
      kindsStr: '',
      size: slice.cursor?.page_size ?? pageSize,
      snap: currentSnapshot,
      cursor: null,
      isFirstPage: true,
      compact: slice.compact_tree ?? false,
      hideUtils: hideUtilities
    })
  }

  const handleDeleteSavedSlice = (sliceId: string) => {
    setSliceActionError(null)
    const sliceApi = window.nexgraph?.semanticSearch as OptionalSemanticSliceApi | undefined
    if (typeof sliceApi?.deleteSlice === 'function') {
      void sliceApi.deleteSlice(projectId, sliceId).then(() => {
        setSavedSlices((prev) => prev.filter((item) => item.id !== sliceId))
      }).catch((err: unknown) => {
        setSliceActionError(msg('Không xoá được lát cắt: {error}', { error: errorMsg(err) }))
      })
      return
    }
    const next = savedSlices.filter((item) => item.id !== sliceId)
    setSavedSlices(next)
    saveLocalSlices(projectId, next)
  }

  const paginationInfo: SlicePaginationInfo = {
    page: currentPageIndex + 1,
    hasMore: activeLockedEntry?.hasMore ?? false,
    skippedCount: activeLockedEntry?.skippedCount ?? 0,
    previousRunDiff
  }

  const shortcutActionsRef = useRef({
    cycleMode: () => {},
    prevPage: () => {},
    nextPage: () => {}
  })
  shortcutActionsRef.current = {
    cycleMode: () => {
      if (!semanticReady) {
        setSearchMode('keyword')
        return
      }
      const order: readonly SemanticSearchMode[] = ['keyword', 'semantic', 'hybrid']
      setSearchMode((cur) => order[(order.indexOf(cur) + 1) % order.length] ?? 'keyword')
    },
    prevPage: goToPrevPage,
    nextPage: goToNextPage
  }

  useEffect(() => registerActiveLocalShortcuts(SEARCH_PANEL_LOCAL_SHORTCUTS), [])
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      const panelEl = searchInputRef.current?.closest('.search-panel')
      if (!panelEl || !(event.target instanceof Node) || !panelEl.contains(event.target)) return
      const stroke = eventToStroke(event)
      if (!stroke) return
      const mac = isMacPlatform()
      const modeStroke = mac ? 'ctrl+alt+m' : 'alt+m'
      const prevStroke = mac ? 'ctrl+alt+[' : 'alt+['
      const nextStroke = mac ? 'ctrl+alt+]' : 'alt+]'
      if (stroke === modeStroke) {
        event.preventDefault()
        event.stopPropagation()
        shortcutActionsRef.current.cycleMode()
        return
      }
      if (stroke === prevStroke) {
        event.preventDefault()
        event.stopPropagation()
        shortcutActionsRef.current.prevPage()
        return
      }
      if (stroke === nextStroke) {
        event.preventDefault()
        event.stopPropagation()
        shortcutActionsRef.current.nextPage()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [])

  return (
    <>
      <input
        ref={searchInputRef}
        type="search"
        aria-label={vi.search.label}
        placeholder={vi.search.placeholder}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || !hits || hits.length === 0) return
          const first = hits[0].node
          if (onOpenCode && first.file && !isVirtualSource(first.file)) onOpenCode(first.file, first.line_start ?? undefined, 1)
          else onOpen(first)
        }}
        autoFocus
      />
      <div className="search-toolbar-row">
        <div className="segmented search-mode-switch" role="radiogroup" aria-label={vi.search.searchModesLabel}>
          {(['keyword', 'semantic', 'hybrid'] as const).map((m) => (
            <button
              key={m}
              type="button"
              role="radio"
              aria-checked={searchMode === m}
              className={searchMode === m ? 'active' : undefined}
              disabled={(m === 'semantic' || m === 'hybrid') && !semanticReady}
              title={(m === 'semantic' || m === 'hybrid') && !semanticReady ? vi.search.semanticHint : undefined}
              onClick={() => setSearchMode(m)}
            >
              {m === 'keyword' ? vi.search.modeKeyword : m === 'semantic' ? vi.search.modeSemantic : vi.search.modeHybrid}
            </button>
          ))}
        </div>
        <button
          type="button"
          className={`search-chip${showExplain ? ' active' : ''}`}
          aria-pressed={showExplain}
          onClick={() => setShowExplain((v) => !v)}
        >
          {tr('Vì sao khớp')}
        </button>
      </div>
      {!semanticReady && <p className="muted small search-semantic-hint">{vi.search.semanticHint}</p>}
      <div className="search-kind-chips" role="group" aria-label={tr('Lọc theo loại nút')}>
        {selectedKinds.length > 0 && (
          <button type="button" className="search-chip" onClick={() => setSelectedKinds([])}>
            {tr('Tất cả')}
          </button>
        )}
        {FILTER_KINDS.map((kind) => {
          const active = selectedKinds.includes(kind)
          return (
            <button
              key={kind}
              type="button"
              className={`search-chip${active ? ' active' : ''}`}
              aria-pressed={active}
              onClick={() => toggleKind(kind)}
            >
              {kindLabel(kind)}
            </button>
          )
        })}
      </div>
      <SavedSliceControls
        query={text}
        mode={searchMode}
        scope={sliceScope}
        kinds={selectedKinds}
        pageSize={pageSize}
        compactTree={compactTree}
        hideUtilities={hideUtilities}
        showFullNames={showFullNames}
        snapshot={currentSnapshot}
        lockedSlice={lockedSlice}
        pagination={paginationInfo}
        staleReason={staleReason ? msgText(staleReason) : null}
        sliceActionError={sliceActionError ? msgText(sliceActionError) : null}
        busy={sliceBusy}
        savedSlices={savedSlices}
        onLockSlice={lockCurrentSlice}
        onUnlockSlice={unlockSlice}
        onChangeScope={setSliceScope}
        onChangePageSize={setPageSize}
        onToggleCompactTree={() => setCompactTree((v) => !v)}
        onToggleHideUtilities={() => setHideUtilities((v) => !v)}
        onToggleShowFullNames={() => setShowFullNames((v) => !v)}
        onPagePrev={goToPrevPage}
        onPageNext={goToNextPage}
        onRerunSlice={rerunSlice}
        onSaveSlice={handleSaveSlice}
        onOpenSavedSlice={handleOpenSavedSlice}
        onDeleteSavedSlice={handleDeleteSavedSlice}
      />
      {loading && <p role="status" className="muted small">{tr('Đang tìm ký hiệu…')}</p>}
      {error && <div className="panel-error"><p role="alert" className="error">{msgText(error)}</p>
        <button type="button" onClick={() => (isSliceLocked ? rerunSlice() : setRetry((value) => value + 1))}>{tr('Thử lại')}</button></div>}
      {hits && hits.length === 0 && !error && <p className="muted">{vi.search.empty}</p>}
      {crossTargetId && (
        <CrossCheckCard
          data={crossData}
          loading={crossBusy}
          error={crossError}
          onClose={() => { crossSeq.current++; setCrossTargetId(null); setCrossData(null); setCrossError(null) }}
          onOpenCode={onOpenCode}
        />
      )}
      {hits && hits.length > 0 && (
        compactTree ? (
          <div className="search-compact-tree" data-testid="search-compact-tree">
            {buildCompactTreeGroups(hits).map((group) => (
              <details key={group.file} open>
                <summary className="mono small">
                  {showFullNames ? group.file : shortPath(group.file, 40)} ({group.hits.length})
                </summary>
                <ul className="search-results">
                  {group.hits.map(({ node, score, explain }) => (
                    <li key={node.id}>
                      <NodeButton
                        node={node}
                        score={score}
                        explain={explain}
                        showExplain={showExplain}
                        showFullName={showFullNames}
                        onOpen={onOpen}
                        onOpenCode={onOpenCode}
                        onCrossCheck={runCrossCheck}
                      />
                    </li>
                  ))}
                </ul>
              </details>
            ))}
          </div>
        ) : (
          <ul className="search-results">
            {hits.map(({ node, score, explain }) => (
              <li key={node.id}>
                <NodeButton
                  node={node}
                  score={score}
                  explain={explain}
                  showExplain={showExplain}
                  showFullName={showFullNames}
                  onOpen={onOpen}
                  onOpenCode={onOpenCode}
                  onCrossCheck={runCrossCheck}
                />
              </li>
            ))}
          </ul>
        )
      )}
    </>
  )
}

function AskGraph({ projectId, revision, onOpen, onShowSubgraph, onOpenFlow }: Props) {
  const [text, setText] = useState('')
  const [traversalMode, setTraversalMode] = useState<'bfs' | 'dfs'>(DEFAULT_ASK_MODE)
  const [depth, setDepth] = useState<number>(DEFAULT_ASK_DEPTH)
  const [budget, setBudget] = useState<number>(DEFAULT_ASK_BUDGET)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<AskResult | null>(null)
  const [error, setError] = useState<Message | null>(null)
  const requestId = useRef(0)

  useEffect(() => {
    void projectId
    void revision
    setBusy(false)
    setResult(null)
    setError(null)
    return () => { requestId.current++ }
  }, [projectId, revision])

  const ask = async () => {
    const q = text.trim()
    if (!q || busy) return
    const next = ++requestId.current
    setBusy(true)
    setResult(null)
    setError(null)
    const isDefault = traversalMode === DEFAULT_ASK_MODE && depth === DEFAULT_ASK_DEPTH && budget === DEFAULT_ASK_BUDGET
    try {
      const answer = isDefault
        ? await window.nexgraph.graph.ask(projectId, q)
        : await window.nexgraph.graph.ask(projectId, q, { mode: traversalMode, depth, budget })
      if (next === requestId.current) setResult(answer)
    } catch (err) {
      if (next === requestId.current) setError(errorMsg(err))
    } finally {
      if (next === requestId.current) setBusy(false)
    }
  }

  return (
    <>
      <input
        type="search"
        aria-label={vi.search.askLabel}
        placeholder={vi.search.askPlaceholder}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => e.key === 'Enter' && void ask()}
        autoFocus
      />
      <div className="ask-options" role="group" aria-label={tr('Tuỳ chọn hỏi đồ thị')}>
        <label className="ask-opt">
          <span>{tr('Duyệt')}</span>
          <select aria-label={tr('Chiến lược duyệt')} value={traversalMode} disabled={busy}
            onChange={(e) => setTraversalMode(e.target.value === 'dfs' ? 'dfs' : 'bfs')}>
            <option value="bfs">BFS</option>
            <option value="dfs">DFS</option>
          </select>
        </label>
        <label className="ask-opt">
          <span>{tr('Độ sâu')}</span>
          <select aria-label={tr('Độ sâu')} value={depth} disabled={busy}
            onChange={(e) => setDepth(Number.parseInt(e.target.value, 10))}>
            {[1, 2, 3, 4, 5, 6].map((d) => (
              <option key={d} value={d}>{d}</option>
            ))}
          </select>
        </label>
        <label className="ask-opt">
          <span>{tr('Ngân sách')}</span>
          <select aria-label={tr('Ngân sách token')} value={budget} disabled={busy}
            onChange={(e) => setBudget(Number.parseInt(e.target.value, 10))}>
            {ASK_BUDGET_OPTIONS.map((opt) => (
              <option key={opt} value={opt}>{formatNumber(opt)}</option>
            ))}
          </select>
        </label>
      </div>
      <button type="button" className="primary" disabled={busy || !text.trim()} onClick={() => void ask()}>{vi.search.modeAsk}</button>
      {busy && <p role="status" className="muted small">{vi.search.asking}</p>}
      {error && <p role="alert" className="error">{msgText(error)}</p>}
      {result && (
        <div className="ask-result">
          {result.ambiguous && result.ambiguous.length > 0 && (
            <>
              <p>{vi.search.askAmbiguous(result.ambiguous.length)}</p>
              <ul className="search-results">
                {result.ambiguous.map((n) => (
                  <li key={n.id}><NodeButton node={n} score={1} showExplain={false} onOpen={onOpen} /></li>
                ))}
              </ul>
            </>
          )}
          {/* Đang chờ chọn node trùng tên thì chưa có kết quả để đếm — đừng hiện "0 node, 0 cạnh" (A3 #9). */}
          {!(result.ambiguous && result.ambiguous.length > 0 && result.nodes.length === 0) && (
            <p>{vi.search.askNodes(result.nodes.length, result.edges.length)}</p>
          )}
          {result.truncated && (
            <p className="muted small">
              {budget === DEFAULT_ASK_BUDGET
                ? vi.search.askTruncated
                : tr('Đã cắt theo ngân sách {n} token', { n: formatNumber(budget) })}
            </p>
          )}
          {onShowSubgraph && result.nodes.length > 0 && (
            <button type="button" className="primary" onClick={() => onShowSubgraph({ nodes: result.nodes, edges: result.edges })}>
              {vi.search.showOnGraph}
            </button>
          )}
          <h4>{vi.search.seeds}</h4>
          <ul className="search-results">
            {result.seeds.map((n) => (
              <li key={n.id}><NodeButton node={n} score={1} showExplain={false} onOpen={onOpen} /></li>
            ))}
          </ul>
          {result.flows && result.flows.length > 0 && (
            <>
              <h4>{vi.flows.related}</h4>
              <ul className="search-results">
                {result.flows.map((f) => (
                  <li key={f.id}>
                    <button type="button" onClick={() => onOpenFlow?.(f.id)}>
                      <b>{f.name}</b>
                      <small className="kind">{vi.flows.kinds[f.kind] ?? f.kind}</small>
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
    </>
  )
}

function AstPatternSearch({ projectId, revision = 0, onOpenCode }: Props) {
  const [selection, setSelection] = useState('')
  const [pattern, setPattern] = useState('')
  const [excludePattern, setExcludePattern] = useState('')
  const [lang, setLang] = useState('')
  const [contextLines, setContextLines] = useState(1)
  const [busy, setBusy] = useState(false)
  const [lastValidResult, setLastValidResult] = useState<AstSearchResult | null>(null)
  const [parseError, setParseError] = useState<Message | null>(null)
  const seqRef = useRef(0)

  useEffect(() => {
    void projectId
    void revision
    seqRef.current++
    setBusy(false)
    setLastValidResult(null)
    setParseError(null)
  }, [projectId, revision])

  const generateFromSelection = () => {
    const built = buildAstPatternFromSelection(selection)
    if (!built.valid) {
      setParseError(msg(built.errorKey ?? 'Đoạn mã chọn không hợp lệ'))
      return
    }
    setPattern(built.pattern)
    setParseError(null)
  }

  const runAst = async () => {
    const trimmed = pattern.trim()
    if (!trimmed || busy) return
    const seq = ++seqRef.current
    setBusy(true)
    setParseError(null)
    const opts: import('@nexgraph/contracts/graph-types').AstSearchOptions = {
      limit: 200,
      captures: true
    }
    if (lang) opts.lang = lang
    if (contextLines > 0) opts.context = contextLines
    if (excludePattern.trim()) opts.excludePattern = excludePattern.trim()
    try {
      const res = await window.nexgraph.graph.astSearch(projectId, trimmed, opts)
      if (seq === seqRef.current) {
        setLastValidResult(res)
        setParseError(null)
      }
    } catch (err) {
      // Lỗi cú pháp mẫu AST hiển thị inline tại ô nhập, giữ nguyên kết quả hợp lệ trước đó.
      if (seq === seqRef.current) setParseError(errorMsg(err))
    } finally {
      if (seq === seqRef.current) setBusy(false)
    }
  }

  return (
    <>
      <div className="ast-builder-box">
        <div className="ast-builder-row">
          <input
            type="text"
            aria-label={tr('Vùng chọn lời gọi')}
            placeholder={tr('Ví dụ: pay(order.total)')}
            value={selection}
            onChange={(e) => setSelection(e.target.value)}
          />
          <button type="button" onClick={generateFromSelection}>
            {tr('Tạo mẫu ($ARG)')}
          </button>
        </div>
        <div className="ast-builder-row">
          <input
            type="text"
            aria-label={tr('Mẫu AST')}
            placeholder={tr('Ví dụ: pay($ARG)')}
            value={pattern}
            onChange={(e) => { setPattern(e.target.value); setParseError(null) }}
            onKeyDown={(e) => { if (e.key === 'Enter') void runAst() }}
          />
        </div>
        <div className="ast-builder-row">
          <input
            type="text"
            aria-label={tr('Loại trừ mẫu')}
            placeholder={tr('Loại trừ: pay(0)')}
            value={excludePattern}
            onChange={(e) => setExcludePattern(e.target.value)}
          />
        </div>
        <div className="ast-options-row">
          <select aria-label={tr('Ngôn ngữ AST')} value={lang} onChange={(e) => setLang(e.target.value)}>
            <option value="">{tr('Tự nhận ngôn ngữ')}</option>
            {AST_LANGS.filter(Boolean).map((l) => (
              <option key={l} value={l}>{l}</option>
            ))}
          </select>
          <select
            aria-label={tr('Dòng ngữ cảnh')}
            value={contextLines}
            onChange={(e) => setContextLines(Number.parseInt(e.target.value, 10))}
          >
            {[0, 1, 2, 3, 5].map((n) => (
              <option key={n} value={n}>{tr('{n} dòng', { n })}</option>
            ))}
          </select>
        </div>
        <button type="button" className="primary" disabled={busy || !pattern.trim()} onClick={() => void runAst()}>
          {tr('Tìm theo mẫu AST')}
        </button>
      </div>
      {busy && <p role="status" className="muted small">{tr('Đang tìm theo mẫu AST…')}</p>}
      {parseError && <p role="alert" className="error">{msgText(parseError)}</p>}
      {lastValidResult && (
        <div className="ast-results">
          <p className="muted small">
            {tr('{count} kết quả AST', { count: lastValidResult.matches.length })}
            {lastValidResult.truncated ? ` — ${tr('còn nữa')}` : ''}
          </p>
          {lastValidResult.matches.length === 0 ? (
            <p className="muted">{vi.search.empty}</p>
          ) : (
            <ul className="search-results">
              {(lastValidResult.matches as ExtendedAstMatch[]).map((m, idx) => {
                const cut = m.file.lastIndexOf('/') + 1
                const dir = cut > 0 ? m.file.slice(0, cut) : ''
                const base = cut > 0 ? m.file.slice(cut) : m.file
                return (
                <li key={`${m.file}:${m.line}:${m.column}:${idx}`}>
                  <button
                    type="button"
                    title={`${m.file}:${m.line}:${m.column}`}
                    onClick={() => onOpenCode?.(m.file, m.line, m.column)}
                  >
                    <span
                      className="ast-loc muted"
                      style={{ display: 'flex', alignItems: 'baseline', width: '100%', minWidth: 0, maxWidth: '100%', overflow: 'hidden' }}
                    >
                      {dir && <span className="ast-loc-dir">{dir}</span>}
                      <span className="ast-loc-base">{base}</span>
                      <span className="ast-loc-pos" style={{ flex: '0 0 auto', flexShrink: 0, whiteSpace: 'nowrap' }}>:{m.line}:{m.column}</span>
                    </span>
                    <span className="ast-match-text">{m.text}</span>
                    {m.captures && Object.keys(m.captures).length > 0 && (
                      <span className="ast-captures-row">
                        {Object.entries(m.captures).map(([k, v]) => (
                          <span key={k} className="search-explain-pill">
                            ${k}={Array.isArray(v) ? v.join(', ') : v}
                          </span>
                        ))}
                      </span>
                    )}
                    {((m.context_before && m.context_before.length > 0) || (m.context_after && m.context_after.length > 0)) && (
                      <span className="ast-context-lines">
                        {[
                          ...(m.context_before ?? []).map((c) => `${c.line}: ${c.text}`),
                          `${m.line}: ${m.text}`,
                          ...(m.context_after ?? []).map((c) => `${c.line}: ${c.text}`)
                        ].join('\n')}
                      </span>
                    )}
                  </button>
                </li>
                )
              })}
            </ul>
          )}
        </div>
      )}
    </>
  )
}

export function SearchPanel(props: Props) {
  const [mode, setMode] = useState<'symbol' | 'ask' | 'ast'>(props.initialMode ?? 'symbol')
  useEffect(() => {
    if (props.initialMode && props.modeRequest) setMode(props.initialMode)
  }, [props.initialMode, props.modeRequest])
  const modes: readonly ('symbol' | 'ask' | 'ast')[] = props.onShowSubgraph ? ['symbol', 'ask', 'ast'] : ['symbol', 'ast']
  return (
    <div className="search-panel">
      <div className="segmented" role="radiogroup" aria-label={tr('Chế độ bảng tìm kiếm')}>
        {modes.map((m) => (
          <button key={m} type="button" role="radio" aria-checked={mode === m} className={mode === m ? 'active' : undefined} onClick={() => setMode(m)}>
            {m === 'symbol' ? vi.search.modeSymbol : m === 'ask' ? vi.search.modeAsk : tr('Mẫu AST')}
          </button>
        ))}
      </div>
      {mode === 'symbol' ? <SymbolSearch {...props} /> : mode === 'ask' ? <AskGraph {...props} /> : <AstPatternSearch {...props} />}
    </div>
  )
}
