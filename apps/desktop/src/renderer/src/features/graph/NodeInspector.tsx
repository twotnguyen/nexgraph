import { useEffect, useState, type CSSProperties } from 'react'
import type { DocSection, GraphNode, NodeExplain } from '@nexgraph/contracts/graph-types'
import { tr, vi } from '../../i18n/strings'
import { kindLabel, kindStyle } from './kindStyle'
import { NodeMemory } from './NodeMemory'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText, type Message } from '../../shared/lib/messages'
import { isVirtualSource } from './virtualSource'

/** Chèn điểm ngắt sau dấu `/` để đường dẫn dài xuống dòng theo thư mục, không bẻ giữa tên tệp. */
const breakablePath = (file: string) =>
  file.split('/').flatMap((part, index, parts) => (index < parts.length - 1 ? [`${part}/`, <wbr key={parts.slice(0, index + 1).join('/')} />] : [part]))

/** Bậc, cụm và cạnh vào/ra theo loại như `explain`: engine đã nhóm sẵn, phần quá 20 node gom theo tệp; hỗ trợ Xem tất cả (limit=200). */
function Explain({ projectId, node, onOpenNode }: { projectId: string; node: GraphNode; onOpenNode?: (n: GraphNode) => void }) {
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
            {g.nodes.map((n) => (
              <li key={n.id}>
                {onOpenNode ? <button type="button" className="link" onClick={() => onOpenNode(n)}>{n.label}</button> : n.label}
              </li>
            ))}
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

export function NodeInspector({ node, onOpenCode, projectId, onOpenNode, onClose }: {
  node: GraphNode | null
  onOpenCode?: (file: string, line: number, lineEnd?: number) => void
  /** Khi có: hiện mục "Giải thích" (láng giềng theo loại cạnh). */
  projectId?: string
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
      {projectId && <Explain projectId={projectId} node={node} onOpenNode={onOpenNode} />}
      {projectId && <NodeMemory projectId={projectId} nodeId={node.id} />}
    </aside>
  )
}
