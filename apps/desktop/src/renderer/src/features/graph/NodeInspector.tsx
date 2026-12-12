import { useEffect, useMemo, useState, type CSSProperties } from 'react'
import type { DocSection, GraphEdge, GraphNode, NodeExplain } from '@nexgraph/contracts/graph-types'
import { tr, vi } from '../../i18n/strings'
import { kindLabel, kindStyle } from './kindStyle'
import { NodeMemory } from './NodeMemory'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText, type Message } from '../../shared/lib/messages'
import { isVirtualSource } from './virtualSource'

type ConfidenceLevel = GraphEdge['confidence']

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

/** Bậc, cụm và cạnh vào/ra theo loại như `explain`: engine đã nhóm sẵn, phần quá 20 node gom theo tệp; hỗ trợ Xem tất cả (limit=200). */
function Explain({ projectId, node, edges, onOpenNode }: {
  projectId: string
  node: GraphNode
  edges?: GraphEdge[]
  onOpenNode?: (n: GraphNode) => void
}) {
  const [info, setInfo] = useState<NodeExplain | null | 'error'>(null)
  const [showAll, setShowAll] = useState(false)
  useEffect(() => {
    void projectId
    void node.id
    setShowAll(false)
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

  const edgeConfidence = useMemo(() => {
    const map = new Map<string, { confidence: ConfidenceLevel; score?: number }>()
    for (const e of edges ?? []) {
      if (e.source === node.id) {
        map.set(`out:${e.type}:${e.target}`, { confidence: e.confidence, score: e.confidence_score })
      }
      if (e.target === node.id) {
        map.set(`in:${e.type}:${e.source}`, { confidence: e.confidence, score: e.confidence_score })
      }
    }
    return map
  }, [edges, node.id])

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
      {info !== null && info !== 'error' && info.groups.map((g) => (
        <details key={`${g.direction}:${g.type}`}>
          <summary className="mono">{g.direction === 'out' ? vi.explain.out(g.type, g.total) : vi.explain.in(g.type, g.total)}</summary>
          <ul>
            {g.nodes.map((n) => {
              const fromProp = edgeConfidence.get(`${g.direction}:${g.type}:${n.id}`)
              const nodeMeta = n as GraphNode & { confidence?: ConfidenceLevel; confidence_score?: number }
              const conf = fromProp?.confidence ?? nodeMeta.confidence
              const score = fromProp?.score ?? nodeMeta.confidence_score
              return (
                <li key={n.id} className="explain-item">
                  {onOpenNode ? <button type="button" className="link" onClick={() => onOpenNode(n)}>{n.label}</button> : n.label}
                  {conf && (
                    <span
                      className={`confidence-badge is-${conf.toLowerCase()}`}
                      title={confidenceTitle(conf, score)}
                    >
                      {confidenceBadgeText(conf, score)}
                    </span>
                  )}
                </li>
              )
            })}
          </ul>
          {g.more_by_file.length > 0 && <p className="muted small">{vi.explain.more(g.more_by_file)}</p>}
        </details>
      ))}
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

export function NodeInspector({ node, onOpenCode, projectId, edges, onOpenNode, onClose }: {
  node: GraphNode | null
  onOpenCode?: (file: string, line: number, lineEnd?: number) => void
  /** Khi có: hiện mục "Giải thích" (láng giềng theo loại cạnh). */
  projectId?: string
  /** Các cạnh lân cận đang tải để gắn nhãn confidence trực tiếp lên từng mục giải thích. */
  edges?: GraphEdge[]
  onOpenNode?: (node: GraphNode) => void
  onClose?: () => void
}) {
  if (!node) return <aside className="inspector muted is-empty">{vi.graph.nothingSelected}</aside>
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
      {projectId && node.kind === 'document' && <ReadSection key={node.id} projectId={projectId} node={node} />}
      {projectId && <Explain projectId={projectId} node={node} edges={edges} onOpenNode={onOpenNode} />}
      {projectId && <NodeMemory projectId={projectId} nodeId={node.id} />}
    </aside>
  )
}
