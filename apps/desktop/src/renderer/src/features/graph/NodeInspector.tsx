import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import type { DocSection, EdgeEvidenceDetail, Evidence, GraphEdge, GraphNode, NodeExplain } from '@nexgraph/contracts/graph-types'
import { tr, vi } from '../../i18n/strings'
import { kindLabel, kindStyle } from './kindStyle'
import { NodeMemory } from './NodeMemory'
import { errorMsg } from '../../shared/lib/errorText'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../shared/lib/escapeStack'
import { msgText, type Message } from '../../shared/lib/messages'
import { isVirtualSource } from './virtualSource'
import './graph-layout.css'

type ConfidenceLevel = GraphEdge['confidence']

const EXPLAIN_GROUP_PAGE_SIZE = 10

export type { EdgeEvidenceDetail }

export type GraphEdgeWithEvidence = Omit<GraphEdge, 'evidence' | 'confidence' | 'confidence_score' | 'origin'> & {
  confidence?: ConfidenceLevel | null
  confidence_score?: number | null
  origin?: string | null
  evidence?: (Omit<Evidence, 'line'> & { line?: number | null } & Partial<EdgeEvidenceDetail>) | null
  source_file?: string | null
  resolution_method?: string | null
  missing_reason?: string | null
  source_label?: string | null
  target_label?: string | null
}

export interface EdgeEvidenceDrawerProps {
  projectId?: string
  edge: GraphEdgeWithEvidence
  sourceNode?: GraphNode | null
  targetNode?: GraphNode | null
  onOpenCode?: (file: string, line: number, lineEnd?: number, column?: number) => void
  onClose?: () => void
  className?: string
  style?: CSSProperties
}

const confidenceTitle = (level: ConfidenceLevel, score?: number): string => {
  const pct = typeof score === 'number' && Number.isFinite(score) ? ` (${Math.round(score * 100)}%)` : ''
  if (level === 'EXTRACTED') return `${tr('Trích xuất trực tiếp từ AST')}${pct}`
  if (level === 'INFERRED') return `${tr('Suy luận từ phân giải kiểu hoặc ngữ nghĩa')}${pct}`
  return `${tr('Mơ hồ — có thể nhiều đích khớp')}${pct}`
}

const confidenceBadgeText = (level: ConfidenceLevel, score?: number): string => {
  if (level !== 'EXTRACTED' && typeof score === 'number' && Number.isFinite(score)) {
    return `${level} ${Math.round(score * 100)}%`
  }
  return level
}

/** Chèn điểm ngắt sau dấu `/` để đường dẫn dài xuống dòng theo thư mục, không bẻ giữa tên tệp. */
const breakablePath = (file: string) =>
  file.split('/').flatMap((part, index, parts) => (index < parts.length - 1 ? [`${part}/`, <wbr key={parts.slice(0, index + 1).join('/')} />] : [part]))

/** Ngăn đọc bằng chứng cạnh & chuỗi phân giải (`C12`): tuyệt đối không bịa số dòng cho cạnh suy luận thiếu dòng. */
export function EdgeEvidenceDrawer({
  projectId,
  edge,
  sourceNode,
  targetNode,
  onOpenCode,
  onClose,
  className,
  style
}: EdgeEvidenceDrawerProps) {
  const ev = edge.evidence
  const staticRawLine = ev?.line ?? null
  const staticLine = typeof staticRawLine === 'number' && Number.isFinite(staticRawLine) && staticRawLine > 0 ? staticRawLine : null
  const [liveEvidence, setLiveEvidence] = useState<EdgeEvidenceDetail | null>(null)
  const [liveLoading, setLiveLoading] = useState(false)
  const [liveError, setLiveError] = useState<Message | null>(null)
  const reqRef = useRef(0)

  useEffect(() => {
    const req = ++reqRef.current
    setLiveEvidence(null)
    setLiveError(null)
    const fetchEdgeEvidence = typeof window !== 'undefined' ? window.nexgraph?.graph?.edgeEvidence : undefined
    if (!projectId || !edge.source || !edge.target || typeof fetchEdgeEvidence !== 'function') {
      setLiveLoading(false)
      return
    }
    let alive = true
    setLiveLoading(true)
    void fetchEdgeEvidence(projectId, {
      sourceId: edge.source,
      targetId: edge.target,
      ...(staticLine != null ? { line: staticLine } : {})
    })
      .then((res) => {
        if (!alive || req !== reqRef.current) return
        const hasLiveRows =
          res &&
          ((typeof res.edge_count === 'number' && res.edge_count > 0) ||
            (Array.isArray(res.resolution_chain) && res.resolution_chain.length > 0) ||
            Boolean(res.missing_reason))
        if (hasLiveRows) {
          setLiveEvidence(res)
        }
      })
      .catch((err) => {
        // Giữ fallback siêu dữ liệu cạnh tĩnh khi engine lỗi, đồng thời báo lỗi trực tiếp thay vì nuốt lỗi.
        if (alive && req === reqRef.current) {
          setLiveEvidence(null)
          setLiveError(errorMsg(err))
        }
      })
      .finally(() => {
        if (alive && req === reqRef.current) setLiveLoading(false)
      })
    return () => {
      alive = false
      reqRef.current += 1
    }
  }, [projectId, edge.source, edge.target, staticLine])

  const sourceFile = liveEvidence?.source_file ?? liveEvidence?.file ?? ev?.source_file ?? edge.source_file ?? ev?.file ?? sourceNode?.file ?? null
  const rawLine = liveEvidence ? (liveEvidence.line ?? null) : staticLine
  const line = typeof rawLine === 'number' && Number.isFinite(rawLine) && rawLine > 0 ? rawLine : null
  const rawCol = liveEvidence ? (liveEvidence.col ?? null) : (ev?.col ?? null)
  const col = typeof rawCol === 'number' && Number.isFinite(rawCol) && rawCol > 0 ? rawCol : null
  const resolutionMethod = liveEvidence?.resolution_method ?? ev?.resolution_method ?? edge.resolution_method ?? ev?.origin ?? edge.origin ?? null
  const confidence = liveEvidence?.confidence ?? ev?.confidence ?? edge.confidence ?? null
  const confidenceScore = liveEvidence?.confidence_score ?? ev?.confidence_score ?? edge.confidence_score ?? null
  const rationale = liveEvidence?.rationale ?? ev?.rationale ?? edge.rationale ?? null
  const missingReason = liveEvidence
    ? (liveEvidence.missing_reason ?? (line == null ? tr('Cạnh suy luận chưa có dòng bằng chứng trực tiếp trong mã nguồn.') : null))
    : (ev?.missing_reason ?? edge.missing_reason ?? (
        line == null ? tr('Cạnh suy luận chưa có dòng bằng chứng trực tiếp trong mã nguồn.') : null
      ))
  const chain = liveEvidence?.resolution_chain ?? []
  const sourceLabel = liveEvidence?.source_label ?? ev?.source_label ?? edge.source_label ?? sourceNode?.label ?? edge.source
  const targetLabel = liveEvidence?.target_label ?? ev?.target_label ?? edge.target_label ?? targetNode?.label ?? edge.target
  const canOpenLine = Boolean(sourceFile && !isVirtualSource(sourceFile) && line != null && onOpenCode)
  const lineLinkLabel = sourceFile && line != null
    ? `${sourceFile}:${line}${col != null ? `:${col}` : ''}`
    : null

  return (
    <section
      className={className ? `edge-evidence-drawer ${className}` : 'edge-evidence-drawer'}
      style={style}
      role="region"
      aria-label={tr('Bằng chứng cạnh')}
    >
      <div className="inspector-head">
        <div>
          <h4>{tr('Bằng chứng cạnh')}</h4>
          <div className="mono small" title={`${edge.source} → ${edge.target}`}>
            <strong>{sourceLabel}</strong>
            <span aria-hidden="true"> → </span>
            <strong>{targetLabel}</strong>
          </div>
        </div>
        {onClose && (
          <button
            type="button"
            className="inspector-close"
            aria-label={tr('Đóng bằng chứng cạnh')}
            title={tr('Đóng')}
            onClick={onClose}
          >
            ×
          </button>
        )}
      </div>

      <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, margin: '6px 0' }}>
        <span className="flow-control-badge">{liveEvidence?.edge_type ?? ev?.edge_type ?? edge.type}</span>
        {confidence && (
          <span
            className={`confidence-badge is-${confidence.toLowerCase()}`}
            title={confidenceTitle(confidence, confidenceScore ?? undefined)}
          >
            {confidenceBadgeText(confidence, confidenceScore ?? undefined)}
          </span>
        )}
        {liveLoading && <span className="muted small" role="status">{tr('Đang tải…')}</span>}
      </div>

      {liveError && (
        <p role="alert" className="error small" style={{ margin: '4px 0 6px' }}>
          {tr('Không tải được bằng chứng live từ engine: {error}', { error: msgText(liveError) })}
        </p>
      )}

      <dl className="edge-evidence-chain small" style={{ display: 'grid', gap: 6, margin: '8px 0 0' }}>
        <div>
          <dt className="muted">{tr('Tệp nguồn')}</dt>
          <dd className="mono" style={{ margin: 0 }}>
            {sourceFile ? breakablePath(sourceFile) : tr('Chưa rõ tệp nguồn')}
          </dd>
        </div>

        <div>
          <dt className="muted">{tr('Vị trí trong mã')}</dt>
          <dd style={{ margin: 0 }}>
            {line != null ? (
              <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6 }}>
                <span className="tabular-num">
                  {col != null
                    ? tr('Dòng {line}, cột {col}', { line, col })
                    : tr('Dòng {line}', { line })}
                </span>
                {canOpenLine && lineLinkLabel && (
                  <button
                    type="button"
                    className="link mono small"
                    onClick={() => onOpenCode?.(sourceFile as string, line, undefined, col ?? undefined)}
                  >
                    {lineLinkLabel}
                  </button>
                )}
              </div>
            ) : (
              <span className="muted">{tr('Chưa có dòng bằng chứng')}</span>
            )}
          </dd>
        </div>

        <div>
          <dt className="muted">{tr('Phương pháp phân giải')}</dt>
          <dd className="mono" style={{ margin: 0 }}>
            {resolutionMethod || tr('Chưa rõ')}
          </dd>
        </div>

        {rationale && (
          <div>
            <dt className="muted">{tr('Giải thích')}</dt>
            <dd style={{ margin: 0 }}>{rationale}</dd>
          </div>
        )}

        {missingReason && (
          <div>
            <dt className="muted">{tr('Lý do thiếu vị trí')}</dt>
            <dd role="note" className="muted" style={{ margin: 0 }}>{missingReason}</dd>
          </div>
        )}

        {chain.length > 1 && (
          <div>
            <dt className="muted">{tr('Chuỗi phân giải ({count})', { count: chain.length })}</dt>
            <dd style={{ margin: 0 }}>
              <ul style={{ margin: '4px 0 0', paddingLeft: 16, display: 'grid', gap: 4 }}>
                {chain.map((item, idx) => {
                  const itemFile = item.source_file
                  const itemLine = typeof item.line === 'number' && item.line > 0 ? item.line : null
                  const itemCol = typeof item.col === 'number' && item.col > 0 ? item.col : null
                  return (
                    <li key={item.edge_id ?? idx} className="mono small">
                      <span>{item.resolution_method ?? item.edge_type ?? 'edge'}</span>
                      {itemFile && itemLine != null && onOpenCode && !isVirtualSource(itemFile) ? (
                        <>
                          {' · '}
                          <button
                            type="button"
                            className="link mono small"
                            onClick={() => onOpenCode(itemFile, itemLine, undefined, itemCol ?? undefined)}
                          >
                            {`${itemFile}:${itemLine}${itemCol != null ? `:${itemCol}` : ''}`}
                          </button>
                        </>
                      ) : itemFile && itemLine != null ? (
                        <span>{` · ${itemFile}:${itemLine}${itemCol != null ? `:${itemCol}` : ''}`}</span>
                      ) : null}
                    </li>
                  )
                })}
              </ul>
            </dd>
          </div>
        )}
      </dl>
    </section>
  )
}

/** Bậc, cụm và cạnh vào/ra theo loại như `explain`: hỗ trợ hai chiều A ↔ B, đệ quy và phân trang từng nhóm. */
function Explain({ projectId, node, edges, onOpenNode, onInspectEdge }: {
  projectId: string
  node: GraphNode
  edges?: GraphEdgeWithEvidence[]
  onOpenNode?: (n: GraphNode) => void
  onInspectEdge?: (edge: GraphEdgeWithEvidence, sourceNode?: GraphNode | null, targetNode?: GraphNode | null) => void
}) {
  const [info, setInfo] = useState<NodeExplain | null | 'error'>(null)
  const [showAll, setShowAll] = useState(false)
  const [groupVisibleLimit, setGroupVisibleLimit] = useState<Record<string, number>>({})
  const prevTargetRef = useRef<string>('')
  useEffect(() => {
    void projectId
    void node.id
    setShowAll(false)
    setGroupVisibleLimit({})
  }, [projectId, node.id])
  useEffect(() => {
    let alive = true
    const targetKey = `${projectId}\0${node.id}`
    if (prevTargetRef.current !== targetKey) {
      prevTargetRef.current = targetKey
      setInfo(null)
    }
    const req = showAll
      ? window.nexgraph.graph.explain(projectId, node.id, { limit: 200 })
      : window.nexgraph.graph.explain(projectId, node.id)
    req
      .then((r) => alive && setInfo(r))
      .catch(() => alive && setInfo('error'))
    return () => {
      alive = false
    }
  }, [projectId, node.id, showAll])

  const edgeByKey = useMemo(() => {
    const map = new Map<string, GraphEdgeWithEvidence>()
    for (const e of edges ?? []) {
      if (e.source === node.id) {
        map.set(`out:${e.type}:${e.target}`, e)
      }
      if (e.target === node.id) {
        map.set(`in:${e.type}:${e.source}`, e)
      }
    }
    return map
  }, [edges, node.id])

  const bidirectionalIds = useMemo(() => {
    const inIds = new Set<string>()
    const outIds = new Set<string>()
    if (info && info !== 'error') {
      for (const g of info.groups) {
        for (const n of g.nodes) {
          if (g.direction === 'in') inIds.add(n.id)
          else outIds.add(n.id)
        }
      }
    }
    const mutual = new Set<string>()
    for (const id of inIds) {
      if (outIds.has(id)) mutual.add(id)
    }
    return mutual
  }, [info])

  const hasMore = info !== null && info !== 'error' && info.groups.some((g) => g.more_by_file.length > 0 || g.total > g.nodes.length)
  return (
    <section className="explain">
      <div className="explain-head">
        <h4>{vi.explain.title}</h4>
        {(hasMore || showAll) && (
          <button type="button" className="link small" onClick={() => setShowAll((v) => !v)}>
            {showAll ? tr('Thu gọn') : tr('Xem tất cả')}
          </button>
        )}
      </div>
      {info === null && <p className="muted">{vi.explain.loading}</p>}
      {info !== null && info !== 'error' && <p className="muted small">{vi.explain.summary(info.degree, info.community?.label ?? null)}</p>}
      {(info === 'error' || info?.groups.length === 0) && <p className="muted">{vi.explain.none}</p>}
      {info !== null && info !== 'error' && info.groups.map((g) => {
        const gKey = `${g.direction}:${g.type}`
        const limit = groupVisibleLimit[gKey] ?? EXPLAIN_GROUP_PAGE_SIZE
        const visibleNodes = g.nodes.slice(0, limit)
        const hasMoreInGroup = g.nodes.length > visibleNodes.length || (!showAll && g.total > g.nodes.length)
        return (
          <details key={gKey}>
            <summary className="mono">{g.direction === 'out' ? vi.explain.out(g.type, g.total) : vi.explain.in(g.type, g.total)}</summary>
            <ul>
              {visibleNodes.map((n) => {
                const matchedEdge = edgeByKey.get(`${g.direction}:${g.type}:${n.id}`)
                const nodeMeta = n as GraphNode & { confidence?: ConfidenceLevel; confidence_score?: number }
                const conf = matchedEdge?.confidence ?? nodeMeta.confidence
                const score = matchedEdge?.confidence_score ?? nodeMeta.confidence_score
                const isSelf = n.id === node.id
                const isMutual = bidirectionalIds.has(n.id) && !isSelf
                const fallbackEdge: GraphEdgeWithEvidence = matchedEdge ?? {
                  id: 0,
                  source: g.direction === 'out' ? node.id : n.id,
                  target: g.direction === 'out' ? n.id : node.id,
                  type: g.type,
                  subtype: null,
                  confidence: conf ?? 'INFERRED',
                  confidence_score: score ?? 0.5,
                  origin: n.origin ?? 'resolver',
                  evidence: null,
                  source_label: g.direction === 'out' ? node.label : n.label,
                  target_label: g.direction === 'out' ? n.label : node.label
                }
                return (
                  <li key={`${gKey}:${n.id}`} className="explain-item">
                    {onOpenNode ? <button type="button" className="link" onClick={() => onOpenNode(n)}>{n.label}</button> : n.label}
                    {isMutual && (
                      <span className="flow-control-badge" title={tr('Phụ thuộc hai chiều A ↔ B')}>
                        A ↔ B
                      </span>
                    )}
                    {isSelf && (
                      <span className="flow-control-badge" title={tr('Tự gọi đệ quy')}>
                        {tr('Đệ quy')}
                      </span>
                    )}
                    {conf && (
                      <span
                        className={`confidence-badge is-${conf.toLowerCase()}`}
                        title={confidenceTitle(conf, score)}
                      >
                        {confidenceBadgeText(conf, score)}
                      </span>
                    )}
                    {onInspectEdge && (
                      <button
                        type="button"
                        className="link small"
                        onClick={() => onInspectEdge(
                          fallbackEdge,
                          g.direction === 'out' ? node : n,
                          g.direction === 'out' ? n : node
                        )}
                      >
                        {tr('Bằng chứng')}
                      </button>
                    )}
                  </li>
                )
              })}
            </ul>
            {hasMoreInGroup && (
              <button
                type="button"
                className="link small"
                onClick={() => {
                  setGroupVisibleLimit((cur) => ({ ...cur, [gKey]: (cur[gKey] ?? EXPLAIN_GROUP_PAGE_SIZE) + EXPLAIN_GROUP_PAGE_SIZE }))
                  if (!showAll && g.total > g.nodes.length) {
                    setShowAll(true)
                  }
                }}
              >
                {tr('Xem thêm')}
              </button>
            )}
            {g.more_by_file.length > 0 && <p className="muted small">{vi.explain.more(g.more_by_file)}</p>}
          </details>
        )
      })}
    </section>
  )
}

function ReadSection({ projectId, node }: { projectId: string; node: GraphNode }) {
  const [section, setSection] = useState<DocSection | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<Message | null>(null)
  const reqRef = useRef(0)
  useEffect(() => {
    void projectId
    void node.id
    reqRef.current += 1
    setSection(null)
    setLoading(false)
    setError(null)
    return () => {
      reqRef.current += 1
    }
  }, [projectId, node.id])
  const read = () => {
    if (loading) return
    const req = ++reqRef.current
    setLoading(true)
    setError(null)
    window.nexgraph.graph
      .section(projectId, node.id)
      .then((res) => {
        if (req === reqRef.current) setSection(res)
      })
      .catch((e: unknown) => {
        if (req === reqRef.current) setError(errorMsg(e))
      })
      .finally(() => {
        if (req === reqRef.current) setLoading(false)
      })
  }
  return (
    <section className="read-section">
      {!section && <button type="button" disabled={loading} onClick={read}>{loading ? tr('Đang tải…') : vi.explain.readSection}</button>}
      {error && <p role="alert" className="error">{msgText(error)}</p>}
      {section && (
        <>
          {section.stale && <p className="warn small">{vi.explain.sectionStale}</p>}
          <pre className="mono">{section.text}</pre>
          {section.truncated && <p role="status" className="muted small">{vi.explain.sectionTruncated(section.file, section.start, section.end)}</p>}
        </>
      )}
    </section>
  )
}

export type SymbolProfileAuthor = {
  author: string
  commits: number
  last_timestamp?: number | null
  source?: string
}

export type SymbolProfileDataTouch = {
  id: string
  label: string
  kind: string
  file?: string | null
  relation?: string
  line?: number | null
}

export type SymbolProfileReachability = {
  flow_id: number
  flow_name: string
  entry_kind: string
  entry_id: string
  entry_label: string
  entry_file?: string | null
  depth: number
  reason: string
}

export type SymbolProfileExport = {
  id: string
  label: string
  kind: string
  file?: string | null
  relation?: string
}

export type SymbolProfileCaller = {
  node: GraphNode
  line?: number | null
  edge_type?: string
  confidence?: string
}

export type SymbolProfileData = {
  resolved: boolean
  ambiguous?: boolean
  candidates?: (GraphNode & { has_real_location?: boolean; summary_only?: boolean })[]
  node?: GraphNode & { has_real_location?: boolean; summary_only?: boolean; summary_kind?: string | null }
  has_real_location?: boolean
  summary_only?: boolean
  summary_kind?: string | null
  intent?: string | null
  depth?: number | null
  reachable_from_entries?: SymbolProfileReachability[]
  exports?: SymbolProfileExport[]
  callers?: SymbolProfileCaller[]
  data_touches?: SymbolProfileDataTouch[]
  authors?: SymbolProfileAuthor[]
  vcs_source?: string | null
  duplicates?: GraphNode[]
}

const hasRealLineSpan = (node: GraphNode): boolean =>
  typeof node.line_start === 'number' && Number.isFinite(node.line_start) && node.line_start >= 1

const formatAuthorTime = (ts?: number | null): string => {
  if (!ts || !Number.isFinite(ts)) return ''
  try {
    return new Date(ts * 1000).toISOString().slice(0, 10)
  } catch {
    return ''
  }
}

export function NodeInspector({
  node,
  onOpenCode,
  projectId,
  edges,
  onOpenNode,
  onClose,
  selectedEdge,
  onCloseEdge,
  profile,
  candidates,
  onSelectCandidate
}: {
  node: GraphNode | null
  onOpenCode?: (file: string, line: number, lineEnd?: number, column?: number) => void
  /** Khi có: hiện mục "Giải thích" (láng giềng theo loại cạnh). */
  projectId?: string
  /** Các cạnh lân cận đang tải để gắn nhãn confidence trực tiếp lên từng mục giải thích. */
  edges?: GraphEdgeWithEvidence[]
  onOpenNode?: (node: GraphNode) => void
  onClose?: () => void
  selectedEdge?: GraphEdgeWithEvidence | null
  onCloseEdge?: () => void
  /** Hồ sơ tất định (C05) truyền trực tiếp hoặc tải từ engine khi có endpoint. */
  profile?: SymbolProfileData | null
  /** Danh sách ứng viên trùng tên khi cần người dùng chọn đúng ngữ cảnh (file, kind). */
  candidates?: GraphNode[]
  onSelectCandidate?: (candidate: GraphNode) => void
}) {
  const [inlineEdge, setInlineEdge] = useState<{
    edge: GraphEdgeWithEvidence
    sourceNode?: GraphNode | null
    targetNode?: GraphNode | null
  } | null>(null)
  const [readingMode, setReadingMode] = useState<'plain' | 'technical'>('plain')
  const [fetchedProfile, setFetchedProfile] = useState<SymbolProfileData | null>(null)
  const [profileError, setProfileError] = useState<Message | null>(null)

  useEffect(() => {
    void node?.id
    setInlineEdge(null)
  }, [node?.id])

  useEffect(() => {
    if (profile !== undefined || !projectId || !node) {
      setFetchedProfile(null)
      setProfileError(null)
      return
    }
    const fetchProfile = typeof window !== 'undefined' ? window.nexgraph?.graph?.symbolProfile : undefined
    if (typeof fetchProfile !== 'function') {
      setProfileError(null)
      return
    }
    let alive = true
    setFetchedProfile(null)
    setProfileError(null)
    void fetchProfile(projectId, { nodeId: node.id, readingLevel: readingMode })
      .then((res) => {
        if (alive && res && (res.resolved || res.ambiguous)) {
          setFetchedProfile(res)
        }
      })
      .catch((err: unknown) => {
        if (alive) setProfileError(errorMsg(err))
      })
    return () => { alive = false }
  }, [profile, projectId, node, readingMode])

  const effectiveProfile = profile !== undefined ? profile : fetchedProfile
  const activeEdge = selectedEdge ?? inlineEdge?.edge ?? null
  const disambiguationCandidates = (candidates && candidates.length > 1)
    ? candidates
    : (effectiveProfile?.ambiguous && effectiveProfile.candidates && effectiveProfile.candidates.length > 1 ? effectiveProfile.candidates : null)

  const canDismissInspector = Boolean(
    (inlineEdge !== null) ||
    (selectedEdge && (onCloseEdge || onClose)) ||
    (onClose && (node || disambiguationCandidates))
  )

  useEscapeLayer(ESCAPE_PRIORITY.INSPECTOR, canDismissInspector, () => {
    if (inlineEdge) {
      setInlineEdge(null)
      return
    }
    if (selectedEdge && onCloseEdge) {
      onCloseEdge()
      return
    }
    onClose?.()
  })

  if (!node && disambiguationCandidates) {
    const pickCandidate = onSelectCandidate ?? onOpenNode
    return (
      <aside className="inspector" aria-label={tr('Chọn ngữ cảnh ký hiệu')}>
        <div className="inspector-head">
          <h3>{tr('Chọn ngữ cảnh cho {name}', { name: disambiguationCandidates[0].label })}</h3>
          {onClose && (
            <button type="button" className="inspector-close" aria-label={tr('Đóng chi tiết nút')} title={tr('Đóng')} onClick={onClose}>×</button>
          )}
        </div>
        <p role="status" className="muted small">{tr('Có {count} ký hiệu trùng tên; chọn đúng tệp và loại trước khi xem hồ sơ:', { count: disambiguationCandidates.length })}</p>
        <ul className="inspector-candidates">
          {disambiguationCandidates.map((cand) => (
            <li key={cand.id}>
              <button type="button" className="link mono small" onClick={() => pickCandidate?.(cand)}>
                {cand.label} · {kindLabel(cand.kind)} · {cand.file ?? tr('không rõ tệp')}{hasRealLineSpan(cand) ? `:${cand.line_start}` : ''}
              </button>
            </li>
          ))}
        </ul>
      </aside>
    )
  }

  if (!node && !activeEdge) return <aside className="inspector muted is-empty">{vi.graph.nothingSelected}</aside>
  if (!node && activeEdge) {
    return (
      <aside className="inspector">
        <EdgeEvidenceDrawer
          projectId={projectId}
          edge={activeEdge}
          onOpenCode={onOpenCode}
          onClose={onCloseEdge ?? onClose}
        />
      </aside>
    )
  }
  if (!node) return null

  const hasFile = Boolean(node.file && !isVirtualSource(node.file))
  const hasRealLine = hasFile && hasRealLineSpan(node)
  const summaryOnly = effectiveProfile?.summary_only ?? !hasRealLine
  const summaryKind = effectiveProfile?.summary_kind ?? (!hasFile ? (node.file ? 'virtual_source' : 'summary_only') : (!hasRealLine ? 'summary_only' : null))
  const where = node.file ? (hasRealLineSpan(node) ? `${node.file}:${node.line_start}–${node.line_end ?? node.line_start}` : node.file) : null
  const color = kindStyle(node.kind).color

  const profileCallers = effectiveProfile?.callers ?? (edges ?? [])
    .filter((e) => e.target === node.id && (e.type === 'CALLS' || e.type === 'HTTP_CALLS' || e.type === 'HANDLES'))
    .map((e) => ({
      node: {
        id: e.source,
        kind: 'function' as const,
        label: e.source_label ?? e.source,
        qualified_name: e.source_label ?? e.source,
        language: node.language,
        file: e.source_file ?? e.evidence?.file ?? null,
        line_start: e.evidence?.line ?? null,
        line_end: null,
        is_test: false,
        origin: e.origin ?? 'ast',
        signature: null,
        community: null
      },
      line: e.evidence?.line ?? null,
      edge_type: e.type,
      confidence: e.confidence ?? undefined
    }))
  const profileExports = effectiveProfile?.exports ?? []
  const profileDataTouches = effectiveProfile?.data_touches ?? []
  const profileAuthors = effectiveProfile?.authors ?? []
  const profileReachable = effectiveProfile?.reachable_from_entries ?? []
  const profileDuplicates = effectiveProfile?.duplicates ?? []
  const deterministicIntent = effectiveProfile?.intent ?? (
    readingMode === 'technical'
      ? `${kindLabel(node.kind)} ${node.qualified_name}${node.signature ? ` · ${node.signature}` : ''} (${profileCallers.length} caller)`
      : tr('{kind} {name}{where}', {
        kind: kindLabel(node.kind),
        name: node.label,
        where: node.file ? ` (${node.file})` : ''
      })
  )

  return (
    <aside className="inspector">
      <div className="inspector-head">
        <h3>{node.label}</h3>
        {onClose && (
          <button type="button" className="inspector-close" aria-label={tr('Đóng chi tiết nút')} title={tr('Đóng')} onClick={onClose}>×</button>
        )}
      </div>
      <p><span className="kind inspector-kind-pill" style={{ '--kind-c': color, color } as CSSProperties}>{kindLabel(node.kind)}</span></p>
      {where && node.file && (
        <p className="mono inspector-path" title={where}>
          {breakablePath(node.file)}{hasRealLineSpan(node) ? `:${node.line_start}–${node.line_end ?? node.line_start}` : ''}
        </p>
      )}
      {node.signature && <p className="mono inspector-sig">{node.signature}</p>}
      {node.is_test && <p>{vi.graph.isTest}</p>}
      {node.origin === 'llm' && <p className="ai-inferred" role="note">{vi.graph.aiInferred}</p>}
      {summaryOnly && (
        <p role="note" className="muted small">
          {summaryKind === 'virtual_source'
            ? tr('Nguồn ảo — không có vị trí dòng nguồn để mở.')
            : tr('Chỉ có tóm tắt — không có vị trí dòng thực.')}
        </p>
      )}
      {hasFile && onOpenCode && (
        <button
          type="button"
          disabled={!hasRealLine}
          title={hasRealLine ? vi.code.open : tr('Không thể mở dòng vì nút chỉ có tóm tắt')}
          onClick={() => { if (hasRealLine) onOpenCode(node.file as string, node.line_start as number, node.line_end ?? undefined) }}
        >{vi.code.open}</button>
      )}
      {disambiguationCandidates && (
        <section className="inspector-profile-section" aria-label={tr('Các tên trùng')}>
          <h4>{tr('Chọn ngữ cảnh trùng tên ({count})', { count: disambiguationCandidates.length })}</h4>
          <ul>
            {disambiguationCandidates.map((cand) => (
              <li key={cand.id}>
                <button type="button" className="link mono small" onClick={() => (onSelectCandidate ?? onOpenNode)?.(cand)}>
                  {cand.file ?? tr('không rõ tệp')} · {kindLabel(cand.kind)}{hasRealLineSpan(cand) ? `:${cand.line_start}` : ''}
                </button>
              </li>
            ))}
          </ul>
        </section>
      )}
      <section className="inspector-profile" aria-label={tr('Hồ sơ symbol')}>
        <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 6, marginTop: 8 }}>
          <h4>{tr('Hồ sơ')}</h4>
          <div role="tablist" aria-label={tr('Mức đọc hồ sơ')} style={{ display: 'flex', gap: 4 }}>
            <button type="button" role="tab" aria-selected={readingMode === 'plain'} className="link small" onClick={() => setReadingMode('plain')}>
              {tr('Dễ hiểu')}
            </button>
            <button type="button" role="tab" aria-selected={readingMode === 'technical'} className="link small" onClick={() => setReadingMode('technical')}>
              {tr('Kỹ thuật')}
            </button>
          </div>
        </div>
        <p className="small" style={{ margin: '4px 0' }}>{deterministicIntent}</p>
        {profileError && (
          <p role="alert" className="error small" style={{ margin: '4px 0' }}>
            {tr('Không tải được hồ sơ chi tiết: {error}', { error: msgText(profileError) })}
          </p>
        )}
        {effectiveProfile?.depth != null && (
          <p className="muted small">{tr('Độ sâu từ điểm vào: {depth}', { depth: effectiveProfile.depth })}</p>
        )}
        {profileReachable.length > 0 && (
          <ul className="small">
            {profileReachable.map((r) => (
              <li key={`${r.flow_id}:${r.entry_id}`}>{r.reason}</li>
            ))}
          </ul>
        )}
        {profileExports.length > 0 && (
          <div className="small" style={{ marginTop: 6 }}>
            <strong>{tr('Exports ({count})', { count: profileExports.length })}</strong>
            <ul>
              {profileExports.map((exp) => (
                <li key={exp.id} className="mono">{exp.label}</li>
              ))}
            </ul>
          </div>
        )}
        {profileCallers.length > 0 && (
          <div className="small" style={{ marginTop: 6 }}>
            <strong>{tr('Callers ({count})', { count: profileCallers.length })}</strong>
            <ul>
              {profileCallers.map((c, idx) => (
                <li key={`${c.node.id}:${c.line ?? idx}`} className="mono">
                  {onOpenNode
                    ? <button type="button" className="link small" onClick={() => onOpenNode(c.node)}>{c.node.label}</button>
                    : c.node.label}
                  {c.line != null ? ` :${c.line}` : ''}
                </li>
              ))}
            </ul>
          </div>
        )}
        {profileDataTouches.length > 0 && (
          <div className="small" style={{ marginTop: 6 }}>
            <strong>{tr('Tác động dữ liệu ({count})', { count: profileDataTouches.length })}</strong>
            <ul>
              {profileDataTouches.map((dt) => (
                <li key={dt.id} className="mono">{dt.label} ({dt.kind})</li>
              ))}
            </ul>
          </div>
        )}
        {profileAuthors.length > 0 && (
          <div className="small" style={{ marginTop: 6 }}>
            <strong>{tr('Tác giả ({source})', { source: effectiveProfile?.vcs_source ?? 'git' })}</strong>
            <ul>
              {profileAuthors.map((a) => (
                <li key={a.author}>
                  {a.author} · {tr('{count} commit', { count: a.commits })}
                  {a.last_timestamp ? ` · ${formatAuthorTime(a.last_timestamp)}` : ''}
                </li>
              ))}
            </ul>
          </div>
        )}
        {profileDuplicates.length > 0 && (
          <div className="small" style={{ marginTop: 6 }}>
            <strong>{tr('Tên trùng ({count})', { count: profileDuplicates.length })}</strong>
            <ul>
              {profileDuplicates.map((dup) => (
                <li key={dup.id} className="mono">
                  {onOpenNode ? (
                    <button type="button" className="link small" onClick={() => onOpenNode(dup)}>
                      {dup.file ?? dup.id}{hasRealLineSpan(dup) ? `:${dup.line_start}` : ''}
                    </button>
                  ) : (
                    <span>{dup.file ?? dup.id}</span>
                  )}
                </li>
              ))}
            </ul>
          </div>
        )}
      </section>
      {activeEdge && (
        <div style={{ marginTop: 10, paddingTop: 10, borderTop: '1px solid var(--color-border)' }}>
          <EdgeEvidenceDrawer
            projectId={projectId}
            edge={activeEdge}
            sourceNode={inlineEdge?.sourceNode ?? (activeEdge.source === node.id ? node : null)}
            targetNode={inlineEdge?.targetNode ?? (activeEdge.target === node.id ? node : null)}
            onOpenCode={onOpenCode}
            onClose={() => {
              if (selectedEdge) onCloseEdge?.()
              else setInlineEdge(null)
            }}
          />
        </div>
      )}
      {projectId && node.kind === 'document' && <ReadSection key={node.id} projectId={projectId} node={node} />}
      {projectId && (
        <Explain
          projectId={projectId}
          node={node}
          edges={edges}
          onOpenNode={onOpenNode}
          onInspectEdge={(edge, sourceNode, targetNode) => setInlineEdge({ edge, sourceNode, targetNode })}
        />
      )}
      {projectId && (
        <NodeMemory
          projectId={projectId}
          nodeId={node.id}
          nodeKind={node.kind}
          relPath={node.file}
          line={node.line_start ?? 1}
          onJumpToLine={onOpenCode ? (relPath, targetLine) => onOpenCode(relPath, targetLine) : undefined}
        />
      )}
    </aside>
  )
}
