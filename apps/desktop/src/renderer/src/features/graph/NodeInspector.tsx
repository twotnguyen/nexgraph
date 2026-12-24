import { useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import type { DocSection, EdgeEvidenceDetail, Evidence, GraphEdge, GraphNode, NodeExplain } from '@nexgraph/contracts/graph-types'
import { tr, vi } from '../../i18n/strings'
import { kindLabel, kindStyle } from './kindStyle'
import { NodeMemory } from './NodeMemory'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText, type Message } from '../../shared/lib/messages'
import { isVirtualSource } from './virtualSource'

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
  useEffect(() => {
    void projectId
    void node.id
    setShowAll(false)
    setGroupVisibleLimit({})
  }, [projectId, node.id])
  useEffect(() => {
    let alive = true
    setInfo(null)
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
  const [error, setError] = useState<Message | null>(null)
  useEffect(() => {
    void projectId
    void node.id
    setSection(null)
    setError(null)
  }, [projectId, node.id])
  const read = () => {
    setError(null)
    window.nexgraph.graph
      .section(projectId, node.id)
      .then(setSection)
      .catch((e: unknown) => setError(errorMsg(e)))
  }
  return (
    <section className="read-section">
      {!section && <button type="button" onClick={read}>{vi.explain.readSection}</button>}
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

export function NodeInspector({ node, onOpenCode, projectId, edges, onOpenNode, onClose, selectedEdge, onCloseEdge }: {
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
}) {
  const [inlineEdge, setInlineEdge] = useState<{
    edge: GraphEdgeWithEvidence
    sourceNode?: GraphNode | null
    targetNode?: GraphNode | null
  } | null>(null)

  useEffect(() => {
    void node?.id
    setInlineEdge(null)
  }, [node?.id])

  const activeEdge = selectedEdge ?? inlineEdge?.edge ?? null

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

  const where = node.file ? (node.line_start ? `${node.file}:${node.line_start}–${node.line_end ?? node.line_start}` : node.file) : null
  const color = kindStyle(node.kind).color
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
          {breakablePath(node.file)}{node.line_start ? `:${node.line_start}–${node.line_end ?? node.line_start}` : ''}
        </p>
      )}
      {node.signature && <p className="mono inspector-sig">{node.signature}</p>}
      {node.is_test && <p>{vi.graph.isTest}</p>}
      {node.origin === 'llm' && <p className="ai-inferred" role="note">{vi.graph.aiInferred}</p>}
      {node.file && !isVirtualSource(node.file) && onOpenCode && (
        <button type="button" onClick={() => onOpenCode(node.file as string, node.line_start ?? 1, node.line_end ?? undefined)}>{vi.code.open}</button>
      )}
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
      {projectId && <NodeMemory projectId={projectId} nodeId={node.id} />}
    </aside>
  )
}
