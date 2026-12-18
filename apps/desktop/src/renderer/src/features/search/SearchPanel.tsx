import { useEffect, useRef, useState } from 'react'
import type { AskResult, GraphEdge, GraphNode, NodeKind, SearchHit } from '@nexgraph/contracts/graph-types'
import type { SemanticSearchMode, SemanticSearchStatus } from '@nexgraph/contracts/semantic-search-types'
import { useDebounced } from '../../shared/lib/useDebounced'
import { vi, tr } from '../../i18n/strings'
import { formatNumber } from '../../shared/lib/locale'
import { msgText, type Message } from '../../shared/lib/messages'
import { errorMsg } from '../../shared/lib/errorText'
import { kindLabel, kindStyle } from '../graph/kindStyle'
import { isVirtualSource } from '../graph/virtualSource'
import { shortPath } from '../../shared/lib/formatPath'

interface Props {
  projectId: string
  revision?: number
  /** Chế độ mặc định khi mở bảng (dùng cho lệnh Hỏi đồ thị từ bảng lệnh). */
  initialMode?: 'symbol' | 'ask'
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

function NodeButton({ node, onOpen, onOpenCode }: { node: GraphNode; onOpen: (n: GraphNode) => void; onOpenCode?: Props['onOpenCode'] }) {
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
      {openCode && (
        <button type="button" className="link" onClick={() => onOpen(node)}>{vi.search.showOnGraph}</button>
      )}
    </div>
  )
}

type SymbolResponse = { projectId: string; query: string; kindsKey: string; mode: SemanticSearchMode; revision: number; hits: SearchHit[] | null; error: Message | null }

function SymbolSearch({ projectId, revision = 0, onOpen, onOpenCode }: Props) {
  const [text, setText] = useState('')
  const [selectedKinds, setSelectedKinds] = useState<NodeKind[]>([])
  const [searchMode, setSearchMode] = useState<SemanticSearchMode>('keyword')
  const [semantic, setSemantic] = useState<SemanticSearchStatus | null>(null)
  const draft = text.trim()
  const query = useDebounced(draft, DEBOUNCE_MS)
  const kindsKey = selectedKinds.join(',')
  const [response, setResponse] = useState<SymbolResponse | null>(null)
  const [retry, setRetry] = useState(0)
  const semanticReady = !!semantic?.available
  const shown = response?.query === draft && response.kindsKey === kindsKey && response.mode === searchMode
    && response.projectId === projectId && response.revision === revision ? response : null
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

  const toggleKind = (kind: NodeKind) => {
    setSelectedKinds((prev) => (prev.includes(kind) ? prev.filter((item) => item !== kind) : [...prev, kind]))
  }

  useEffect(() => {
    void retry
    let alive = true
    setResponse(null)
    if (!query) {
      return
    }
    const kinds = kindsKey ? kindsKey.split(',') : undefined
    const opts: { limit: number; kinds?: NodeKind[]; mode?: SemanticSearchMode } = { limit: LIMIT }
    if (kinds) opts.kinds = selectedKinds
    if (searchMode !== 'keyword') opts.mode = searchMode
    window.nexgraph.graph
      .search(projectId, query, opts)
      .then((r) => alive && setResponse({ projectId, query, kindsKey, mode: searchMode, revision, hits: r, error: null }))
      .catch((err: unknown) => {
        if (alive) setResponse({ projectId, query, kindsKey, mode: searchMode, revision, hits: null, error: errorMsg(err) })
      })
    return () => { alive = false }
  }, [projectId, query, kindsKey, retry, revision, searchMode, selectedKinds])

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
      {hits && hits.length > 0 && (
        <ul className="search-results">
          {hits.map(({ node }) => (
            <li key={node.id}><NodeButton node={node} onOpen={onOpen} onOpenCode={onOpenCode} /></li>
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
                  <li key={n.id}><NodeButton node={n} onOpen={onOpen} /></li>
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
              <li key={n.id}><NodeButton node={n} onOpen={onOpen} /></li>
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

export function SearchPanel(props: Props) {
  const [mode, setMode] = useState<'symbol' | 'ask'>(props.initialMode ?? 'symbol')
  useEffect(() => {
    if (props.initialMode && props.modeRequest) setMode(props.initialMode)
  }, [props.initialMode, props.modeRequest])
  return (
    <div className="search-panel">
      {props.onShowSubgraph && (
        <div className="segmented" role="radiogroup" aria-label={vi.search.label}>
          {(['symbol', 'ask'] as const).map((m) => (
            <button key={m} type="button" role="radio" aria-checked={mode === m} className={mode === m ? 'active' : undefined} onClick={() => setMode(m)}>
              {m === 'symbol' ? vi.search.modeSymbol : vi.search.modeAsk}
            </button>
          ))}
        </div>
      )}
      {mode === 'symbol' ? <SymbolSearch {...props} /> : <AskGraph {...props} />}
    </div>
  )
}
