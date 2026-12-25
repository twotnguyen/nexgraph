import { useEffect, useRef, useState } from 'react'
import type { AskResult, AstSearchMatch, AstSearchResult, GraphEdge, GraphNode, NodeKind } from '@nexgraph/contracts/graph-types'
import type { SemanticSearchMode, SemanticSearchStatus } from '@nexgraph/contracts/semantic-search-types'
import { useDebounced } from '../../shared/lib/useDebounced'
import { vi, tr } from '../../i18n/strings'
import { formatNumber } from '../../shared/lib/locale'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { errorMsg } from '../../shared/lib/errorText'
import { kindLabel, kindStyle } from '../graph/kindStyle'
import { isVirtualSource } from '../graph/virtualSource'
import { shortPath } from '../../shared/lib/formatPath'
import { buildAstPatternFromSelection } from './astPatternBuilder'
import { fetchCrossCheck, type CrossCheckData, type ExplainedSearchHit, type SearchExplainDetail } from './crossCheck'
import './search-panel.css'

interface Props {
  projectId: string
  revision?: number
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

const DEBOUNCE_MS = 200
const LIMIT = 30
const FILTER_KINDS: readonly NodeKind[] = ['function', 'method', 'class', 'file', 'document', 'concept', 'test', 'route', 'table']
const DEFAULT_ASK_MODE = 'bfs' as const
const DEFAULT_ASK_DEPTH = 2
const DEFAULT_ASK_BUDGET = 2000
const ASK_BUDGET_OPTIONS = [500, 1000, 2000, 4000, 8000] as const
const AST_LANGS = ['', 'python', 'typescript', 'tsx', 'javascript', 'jsx', 'dart', 'go', 'rust', 'java', 'csharp'] as const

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
  onOpen,
  onOpenCode,
  onCrossCheck
}: {
  node: GraphNode
  score: number
  explain?: SearchExplainDetail
  showExplain: boolean
  onOpen: (n: GraphNode) => void
  onOpenCode?: Props['onOpenCode']
  onCrossCheck?: (n: GraphNode) => void
}) {
  const source = node.file && (node.line_start ? `${node.file}:${node.line_start}` : node.file)
  const displaySource = node.file && (node.line_start ? `${shortPath(node.file, 32)}:${node.line_start}` : shortPath(node.file, 36))
  const file = node.file
  // Cột 1 để con trỏ đặt đúng dòng của symbol, không chỉ cuộn tới đó.
  // Nguồn ảo rơi về chọn trên graph như trước (review-50 M1).
  const openCode = onOpenCode && file && !isVirtualSource(file)
    ? () => onOpenCode(file, node.line_start ?? undefined, 1) : null
  return (
    <div className="search-hit">
      <button type="button" className="entry" onClick={openCode ?? (() => onOpen(node))}>
        <b>{node.label}</b>
        <span className="kind" style={{ color: kindStyle(node.kind).color }}>{kindLabel(node.kind)}</span>
        {source && <span className="mono muted" title={source}>{displaySource}</span>}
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

function SymbolSearch({ projectId, revision = 0, onOpen, onOpenCode }: Props) {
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

  const [crossTargetId, setCrossTargetId] = useState<string | null>(null)
  const [crossData, setCrossData] = useState<CrossCheckData | null>(null)
  const [crossBusy, setCrossBusy] = useState(false)
  const [crossError, setCrossError] = useState<Message | null>(null)
  const crossSeq = useRef(0)

  const semanticReady = !!semantic?.available
  const shown = response?.query === draft && response.kindsKey === kindsKey && response.mode === searchMode
    && response.explain === showExplain && response.projectId === projectId && response.revision === revision ? response : null
  const hits = shown?.hits
  const error = shown?.error
  const loading = !!draft && !shown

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
    if (!semanticReady && searchMode !== 'keyword') setSearchMode('keyword')
  }, [semanticReady, searchMode])

  useEffect(() => {
    if (!semantic || !semantic.enabled || semantic.available) return
    const timer = setInterval(() => {
      window.nexgraph.semanticSearch.status(projectId).then(setSemantic).catch(() => {})
    }, 1000)
    return () => clearInterval(timer)
  }, [projectId, semantic])

  useEffect(() => {
    void projectId
    void revision
    crossSeq.current++
    setCrossTargetId(null)
    setCrossData(null)
    setCrossBusy(false)
    setCrossError(null)
  }, [projectId, revision])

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
  }, [projectId, query, kindsKey, retry, revision, searchMode, selectedKinds, showExplain])

  return (
    <>
      <input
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
      {loading && <p role="status" className="muted small">{tr('Đang tìm ký hiệu…')}</p>}
      {error && <div className="panel-error"><p role="alert" className="error">{msgText(error)}</p>
        <button type="button" onClick={() => setRetry((value) => value + 1)}>{tr('Thử lại')}</button></div>}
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
        <ul className="search-results">
          {hits.map(({ node, score, explain }) => (
            <li key={node.id}>
              <NodeButton
                node={node}
                score={score}
                explain={explain}
                showExplain={showExplain}
                onOpen={onOpen}
                onOpenCode={onOpenCode}
                onCrossCheck={runCrossCheck}
              />
            </li>
          ))}
        </ul>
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
              {(lastValidResult.matches as ExtendedAstMatch[]).map((m, idx) => (
                <li key={`${m.file}:${m.line}:${m.column}:${idx}`}>
                  <button
                    type="button"
                    onClick={() => onOpenCode?.(m.file, m.line, m.column)}
                  >
                    <span className="mono muted">{m.file}:{m.line}:{m.column}</span>
                    <span className="mono">{m.text}</span>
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
              ))}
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
