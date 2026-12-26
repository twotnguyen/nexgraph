import { Background, Controls, Handle, Position, ReactFlow, useEdgesState, useNodesState, type Edge, type Node, type NodeProps } from '@xyflow/react'
import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react'
import type { GraphNode } from '@nexgraph/contracts/graph-types'
import { tr } from '../../i18n/strings'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { useTheme } from '../../shared/lib/useTheme'
import { useLocale } from '../../shared/lib/locale'
import { dotEdge, dotEdgeTypes } from '../../shared/ui/dotGraph'
import { kindLabel, kindStyle } from './kindStyle'
import type { GraphEdgeWithEvidence } from './NodeInspector'
import { isVirtualSource } from './virtualSource'

export const MAX_CODE_CARDS = 6
export const CODE_CARD_W = 340
export const CODE_CARD_H = 260
export const CODE_CARD_GAP_X = 48
export const CODE_CARD_GAP_Y = 36

export interface FocusCallSiteItem {
  key: string
  order: number
  line: number
  col: number
  targetId: string
  targetLabel: string
  controlLabel?: string | null
  edge?: GraphEdgeWithEvidence
}

export interface FocusPinnedCodeCardProps {
  node: GraphNode
  code: string | null
  startLine: number
  loading: boolean
  error: Message | null
  callSites: FocusCallSiteItem[]
  selectedSiteKey?: string | null
  highlightedLine?: number | null
  highlightedCol?: number | null
  partialExtractionWarning?: string | null
  canGoBack?: boolean
  backLabel?: string | null
  onSelectCallSite?: (site: FocusCallSiteItem) => void
  onOpenDefinition?: (targetId: string, site?: FocusCallSiteItem) => void
  onGoBack?: () => void
  onOpenCode?: (file: string, line: number, lineEnd?: number, column?: number) => void
  onInspectEdge?: (edge: GraphEdgeWithEvidence) => void
}

function renderLineWithColumnHighlight(lineText: string, col: number | null | undefined) {
  if (!lineText) return ' '
  if (col == null || col < 1 || col > lineText.length) return lineText
  const idx = col - 1
  const prefix = lineText.slice(0, idx)
  const rest = lineText.slice(idx)
  const tokenMatch = /^[A-Za-z0-9_$]+/.exec(rest)
  const tokenLen = tokenMatch ? tokenMatch[0].length : 1
  const highlighted = rest.slice(0, tokenLen)
  const suffix = rest.slice(tokenLen)
  return (
    <>
      {prefix}
      <mark className="focus-col-mark" data-col={col}>{highlighted}</mark>
      {suffix}
    </>
  )
}

/**
 * Thẻ mã ghim duy nhất cho cột giữa của chế độ Tập trung 3 cột (`C01`).
 * Chỉ phục vụ đọc và truy vết vị trí gọi của một nút đang chọn (không phải không gian đa thẻ `G012`).
 */
export function FocusPinnedCodeCard({
  node,
  code,
  startLine,
  loading,
  error,
  callSites,
  selectedSiteKey,
  highlightedLine,
  highlightedCol,
  partialExtractionWarning,
  canGoBack,
  backLabel,
  onSelectCallSite,
  onOpenDefinition,
  onGoBack,
  onOpenCode,
  onInspectEdge
}: FocusPinnedCodeCardProps) {
  const color = kindStyle(node.kind).color
  const lines = useMemo(() => (code != null ? code.split('\n') : []), [code])
  const endLine = startLine + Math.max(0, lines.length - 1)
  const activeSite = useMemo(
    () => callSites.find((s) => s.key === selectedSiteKey) ?? null,
    [callSites, selectedSiteKey]
  )
  const activeLine = highlightedLine ?? activeSite?.line ?? null
  const activeCol = highlightedCol ?? activeSite?.col ?? null

  const sitesByLine = useMemo(() => {
    const map = new Map<number, FocusCallSiteItem[]>()
    for (const s of callSites) {
      if (s.line >= startLine && s.line <= endLine) {
        const list = map.get(s.line) ?? []
        list.push(s)
        map.set(s.line, list)
      }
    }
    return map
  }, [callSites, startLine, endLine])

  return (
    <section
      className="code-card-node focus-pinned-code-card"
      style={{ width: '100%', '--node-c': color, display: 'flex', flexDirection: 'column', minHeight: 0 } as CSSProperties}
      aria-label={tr('Mã đang chọn')}
      data-node-id={node.id}
    >
      <header className="code-card-head">
        <div className="code-card-title">
          <strong title={node.label}>{node.label}</strong>
          <span className="kind" style={{ color }}>{kindLabel(node.kind)}</span>
        </div>
        <div className="code-card-actions">
          {canGoBack && onGoBack && (
            <button
              type="button"
              className="code-card-btn"
              title={backLabel ?? tr('Quay lại vị trí trước')}
              onClick={onGoBack}
            >
              {tr('Quay lại')}
            </button>
          )}
          {activeSite && onOpenDefinition && (
            <button
              type="button"
              className="code-card-btn"
              onClick={() => onOpenDefinition(activeSite.targetId, activeSite)}
            >
              {tr('Mở định nghĩa')}
            </button>
          )}
          {node.file && !isVirtualSource(node.file) && onOpenCode && (
            <button
              type="button"
              className="code-card-btn"
              title={tr('Mở trong trình soạn thảo')}
              onClick={() => onOpenCode(node.file as string, activeLine ?? node.line_start ?? 1, node.line_end ?? undefined, activeCol ?? undefined)}
            >
              {tr('Mở mã')}
            </button>
          )}
        </div>
      </header>

      {node.file && (
        <div className="code-card-file mono muted small" title={node.file}>
          {node.file}
          {activeLine != null
            ? `:${activeLine}${activeCol != null ? `:${activeCol}` : ''}`
            : node.line_start
              ? `:${node.line_start}`
              : ''}
        </div>
      )}

      {partialExtractionWarning && (
        <p role="note" className="warn small" style={{ margin: '4px 9px 0' }}>
          {partialExtractionWarning}
        </p>
      )}

      {activeLine != null && (
        <div className="muted small" style={{ padding: '4px 9px 0', display: 'flex', alignItems: 'center', gap: 8 }} role="status">
          <span>
            {activeCol != null
              ? tr('Đang tô vị trí L{line}:{col}', { line: activeLine, col: activeCol })
              : tr('Đang tô dòng L{line}', { line: activeLine })}
          </span>
          {activeSite?.edge && onInspectEdge && (
            <button type="button" className="link small" onClick={() => onInspectEdge(activeSite.edge as GraphEdgeWithEvidence)}>
              {tr('Bằng chứng')}
            </button>
          )}
        </div>
      )}

      <div className="code-card-body" style={{ flex: 1, maxHeight: 340, overflow: 'auto' }}>
        {loading && <p className="muted small" style={{ padding: '0 9px' }}>{tr('Đang tải mã nguồn…')}</p>}
        {!loading && error && <p role="alert" className="error small" style={{ padding: '0 9px' }}>{msgText(error)}</p>}
        {!loading && !error && lines.length === 0 && (
          <p className="muted small" style={{ padding: '0 9px' }}>{tr('Không có đoạn mã để hiển thị cho nút này.')}</p>
        )}
        {!loading && !error && lines.length > 0 && (
          <div className="code-card-lines mono">
            {lines.map((lineText, idx) => {
              const lineNo = startLine + idx
              const isHighlighted = activeLine === lineNo
              const lineSites = sitesByLine.get(lineNo)
              return (
                <div
                  key={lineNo}
                  className={`code-card-line${lineSites ? ' has-callee' : ''}${isHighlighted ? ' is-highlighted' : ''}`}
                  data-line={lineNo}
                  data-highlighted={isHighlighted ? 'true' : undefined}
                  style={isHighlighted ? { background: 'var(--accent-soft)', outline: '1px solid var(--blue)' } : undefined}
                >
                  <span className="code-card-lineno">{lineNo}</span>
                  <span className="code-card-text">
                    {isHighlighted ? renderLineWithColumnHighlight(lineText, activeCol) : (lineText || ' ')}
                  </span>
                  {lineSites && (
                    <span className="code-card-badges">
                      {lineSites.map((site) => (
                        <button
                          key={site.key}
                          type="button"
                          className={`code-card-callee-btn${site.key === selectedSiteKey ? ' active' : ''}`}
                          aria-pressed={site.key === selectedSiteKey}
                          onClick={() => onSelectCallSite?.(site)}
                        >
                          {`#${site.order + 1} → ${site.targetLabel} (L${site.line}:${site.col})`}
                        </button>
                      ))}
                    </span>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>

      {callSites.length > 0 && (
        <footer className="code-card-footer">
          {callSites.map((site) => (
            <button
              key={site.key}
              type="button"
              className={`code-card-callee-btn${site.key === selectedSiteKey ? ' active' : ''}`}
              aria-pressed={site.key === selectedSiteKey}
              onClick={() => onSelectCallSite?.(site)}
            >
              {`#${site.order + 1} · ${site.targetLabel} · L${site.line}:${site.col}`}
            </button>
          ))}
        </footer>
      )}
    </section>
  )
}

export interface CodeCardCallee {
  targetId: string
  targetLabel: string
  line: number | null
  edgeType: string
  controlLabel?: string | null
  targetNode?: GraphNode
}

export interface CodeCardData extends Record<string, unknown> {
  node: GraphNode
  code: string | null
  startLine: number
  loading: boolean
  error: Message | null
  callees: CodeCardCallee[]
  onOpenCallee: (callee: CodeCardCallee, sourceId: string) => void
  onCloseCard: (nodeId: string) => void
  onOpenCode?: (file: string, line: number, lineEnd?: number) => void
}

const hiddenHandle: CSSProperties = { opacity: 0.4, width: 7, height: 7 }

/**
 * Thẻ mã nguồn có thể kéo thả trên canvas đồ thị (W3.4 — clean-room 100%).
 * Hiển thị đoạn mã từ `/code` và gắn nút callee ngay tại dòng bằng chứng (`dong_bang_chung`).
 */
export function CodeCardNode({ data, selected }: NodeProps<Node<CodeCardData>>) {
  const { node, code, startLine, loading, error, callees, onOpenCallee, onCloseCard, onOpenCode } = data
  const color = kindStyle(node.kind).color
  const lines = useMemo(() => (code != null ? code.split('\n') : []), [code])
  const endLine = startLine + Math.max(0, lines.length - 1)

  const calleesByLine = useMemo(() => {
    const map = new Map<number, CodeCardCallee[]>()
    for (const c of callees) {
      if (c.line != null && c.line >= startLine && c.line <= endLine) {
        const list = map.get(c.line) ?? []
        if (!list.some((item) => item.targetId === c.targetId)) list.push(c)
        map.set(c.line, list)
      }
    }
    return map
  }, [callees, startLine, endLine])

  const extraCallees = useMemo(() => {
    const shown = new Set<string>()
    for (const list of calleesByLine.values()) {
      for (const c of list) shown.add(c.targetId)
    }
    return callees.filter((c, idx, arr) => !shown.has(c.targetId) && arr.findIndex((x) => x.targetId === c.targetId) === idx)
  }, [callees, calleesByLine])

  return (
    <div
      className={`code-card-node${selected ? ' selected' : ''}`}
      style={{ width: CODE_CARD_W, minHeight: 160, maxHeight: CODE_CARD_H + 60, '--node-c': color } as CSSProperties}
      data-node-id={node.id}
    >
      <Handle type="target" position={Position.Left} style={hiddenHandle} isConnectable={false} />
      <Handle type="source" position={Position.Right} style={hiddenHandle} isConnectable={false} />
      <header className="code-card-head">
        <div className="code-card-title">
          <strong title={node.label}>{node.label}</strong>
          <span className="kind" style={{ color }}>{kindLabel(node.kind)}</span>
        </div>
        <div className="code-card-actions">
          {node.file && !isVirtualSource(node.file) && onOpenCode && (
            <button
              type="button"
              className="code-card-btn nodrag"
              title={tr('Mở trong trình soạn thảo')}
              onClick={() => onOpenCode(node.file as string, node.line_start ?? 1, node.line_end ?? undefined)}
            >
              {tr('Mở mã')}
            </button>
          )}
          <button
            type="button"
            className="code-card-btn code-card-close nodrag"
            aria-label={tr('Đóng thẻ mã {name}', { name: node.label })}
            onClick={() => onCloseCard(node.id)}
          >
            ×
          </button>
        </div>
      </header>
      {node.file && (
        <div className="code-card-file mono muted small" title={node.file}>
          {node.file}{node.line_start ? `:${node.line_start}` : ''}
        </div>
      )}
      <div className="code-card-body nodrag nowheel">
        {loading && <p className="muted small">{tr('Đang tải mã nguồn…')}</p>}
        {!loading && error && <p className="error small">{msgText(error)}</p>}
        {!loading && !error && lines.length === 0 && (
          <p className="muted small">{tr('Không có đoạn mã để hiển thị cho nút này.')}</p>
        )}
        {!loading && !error && lines.length > 0 && (
          <div className="code-card-lines mono">
            {lines.map((lineText, idx) => {
              const lineNo = startLine + idx
              const lineCallees = calleesByLine.get(lineNo)
              return (
                <div key={lineNo} className={`code-card-line${lineCallees ? ' has-callee' : ''}`} data-line={lineNo}>
                  <span className="code-card-lineno">{lineNo}</span>
                  <span className="code-card-text">{lineText || ' '}</span>
                  {lineCallees && (
                    <span className="code-card-badges">
                      {lineCallees.map((callee) => (
                        <button
                          key={`${lineNo}:${callee.targetId}`}
                          type="button"
                          className="code-card-callee-btn"
                          title={tr('Mở thẻ mã cho {name} (dòng {line})', { name: callee.targetLabel, line: lineNo })}
                          onClick={(e) => {
                            e.stopPropagation()
                            onOpenCallee(callee, node.id)
                          }}
                        >
                          → {callee.targetLabel}
                          {callee.controlLabel ? ` · ${callee.controlLabel}` : ''}
                        </button>
                      ))}
                    </span>
                  )}
                </div>
              )
            })}
          </div>
        )}
      </div>
      {extraCallees.length > 0 && (
        <footer className="code-card-footer nodrag">
          {extraCallees.slice(0, 6).map((callee) => (
            <button
              key={callee.targetId}
              type="button"
              className="code-card-callee-btn"
              title={callee.line ? `${callee.targetLabel} (L${callee.line})` : callee.targetLabel}
              onClick={(e) => {
                e.stopPropagation()
                onOpenCallee(callee, node.id)
              }}
            >
              → {callee.targetLabel}
              {callee.line != null ? `:${callee.line}` : ''}
            </button>
          ))}
        </footer>
      )}
    </div>
  )
}

export const codeCardNodeTypes = { codeCard: CodeCardNode }

const overlaps = (a: { x: number; y: number }, b: { x: number; y: number }): boolean =>
  Math.abs(a.x - b.x) < CODE_CARD_W + 16 && Math.abs(a.y - b.y) < CODE_CARD_H + 16

/** Đặt thẻ callee kế bên thẻ caller, tự dịch xuống dưới nếu ô bên cạnh đã có thẻ khác. */
export function adjacentCardPosition(
  sourcePos: { x: number; y: number },
  existing: readonly { x: number; y: number }[]
): { x: number; y: number } {
  const baseX = sourcePos.x + CODE_CARD_W + CODE_CARD_GAP_X
  let y = sourcePos.y
  for (let step = 0; step < MAX_CODE_CARDS * 2; step++) {
    const candidate = { x: baseX, y }
    if (!existing.some((pos) => overlaps(pos, candidate))) return candidate
    y += CODE_CARD_H + CODE_CARD_GAP_Y
  }
  return { x: baseX, y }
}

/**
 * Tự sắp xếp các thẻ mã theo tầng gọi (caller → callee), đảm bảo 0 chồng lấp (clean-room).
 */
export function autoArrangeCodeCards(
  cardIds: readonly string[],
  edges: readonly { source: string; target: string }[]
): Record<string, { x: number; y: number }> {
  const idSet = new Set(cardIds)
  const inDeg = new Map<string, number>(cardIds.map((id) => [id, 0]))
  const outMap = new Map<string, string[]>(cardIds.map((id) => [id, []]))
  for (const e of edges) {
    if (!idSet.has(e.source) || !idSet.has(e.target) || e.source === e.target) continue
    outMap.get(e.source)?.push(e.target)
    inDeg.set(e.target, (inDeg.get(e.target) ?? 0) + 1)
  }

  const colOf = new Map<string, number>()
  const queue = cardIds.filter((id) => (inDeg.get(id) ?? 0) === 0)
  if (queue.length === 0 && cardIds.length > 0) queue.push(cardIds[0])
  for (const root of queue) colOf.set(root, 0)

  let head = 0
  while (head < queue.length) {
    const cur = queue[head++]
    const curCol = colOf.get(cur) ?? 0
    for (const next of outMap.get(cur) ?? []) {
      if (!colOf.has(next)) {
        colOf.set(next, curCol + 1)
        queue.push(next)
      }
    }
  }
  for (const id of cardIds) {
    if (!colOf.has(id)) colOf.set(id, 0)
  }

  const columns = new Map<number, string[]>()
  for (const id of cardIds) {
    const col = colOf.get(id) ?? 0
    const bucket = columns.get(col) ?? []
    bucket.push(id)
    columns.set(col, bucket)
  }

  const positions: Record<string, { x: number; y: number }> = {}
  const sortedCols = [...columns.keys()].sort((a, b) => a - b)
  sortedCols.forEach((col, colIdx) => {
    const items = columns.get(col) ?? []
    items.forEach((id, rowIdx) => {
      positions[id] = {
        x: colIdx * (CODE_CARD_W + CODE_CARD_GAP_X),
        y: rowIdx * (CODE_CARD_H + CODE_CARD_GAP_Y)
      }
    })
  })
  return positions
}

interface CardRecord {
  node: GraphNode
  code: string | null
  startLine: number
  loading: boolean
  error: Message | null
  callees: CodeCardCallee[]
  pos: { x: number; y: number }
}

interface BoardProps {
  projectId: string
  seedNode: GraphNode
  graphNodes: Map<string, GraphNode>
  graphEdges: GraphEdgeWithEvidence[]
  onOpenCode?: (file: string, line: number, lineEnd?: number) => void
  onSelectNode?: (node: GraphNode) => void
  onClose: () => void
}

function calleesForNode(nodeId: string, nodesMap: Map<string, GraphNode>, edgesList: GraphEdgeWithEvidence[]): CodeCardCallee[] {
  const seen = new Set<string>()
  const out: CodeCardCallee[] = []
  for (const e of edgesList) {
    if (e.source !== nodeId) continue
    if (e.type !== 'CALLS' && e.type !== 'HTTP_CALLS' && e.type !== 'HANDLES' && e.type !== 'REFERENCES') continue
    const targetNode = nodesMap.get(e.target)
    const key = `${e.target}:${e.evidence?.line ?? ''}`
    if (seen.has(key)) continue
    seen.add(key)
    out.push({
      targetId: e.target,
      targetLabel: targetNode?.label ?? e.target.split('::').pop()?.split('#')[0] ?? e.target,
      line: e.evidence?.line ?? null,
      edgeType: e.type,
      controlLabel: e.control_label ?? null,
      targetNode
    })
  }
  return out
}

/** Không gian Code-as-a-Graph (W3.4): mở tối đa 6 thẻ mã nguồn kéo thả nối theo lời gọi, kèm Auto-arrange. */
export function CodeCardBoard({ projectId, seedNode, graphNodes, graphEdges, onOpenCode, onSelectNode, onClose }: BoardProps) {
  const theme = useTheme()
  useLocale()
  const [cards, setCards] = useState<CardRecord[]>([])
  const [cardEdges, setCardEdges] = useState<{ source: string; target: string; type: string }[]>([])
  const [capNotice, setCapNotice] = useState<Message | null>(null)
  const nodesRef = useRef(new Map<string, GraphNode>(graphNodes))
  const edgesRef = useRef<GraphEdgeWithEvidence[]>(graphEdges)
  const mountedRef = useRef(true)
  const projectIdRef = useRef(projectId)
  const prevProjectIdRef = useRef(projectId)
  if (prevProjectIdRef.current !== projectId) {
    prevProjectIdRef.current = projectId
    nodesRef.current = new Map(graphNodes)
  } else {
    nodesRef.current = new Map([...nodesRef.current, ...graphNodes])
  }
  projectIdRef.current = projectId
  edgesRef.current = graphEdges
  const cardsRef = useRef(cards)
  cardsRef.current = cards

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  const loadCodeForCard = useCallback((node: GraphNode) => {
    if (!node.file || isVirtualSource(node.file) || !window.nexgraph?.graph?.code) {
      setCards((cur) => cur.map((c) => (c.node.id === node.id ? { ...c, loading: false, code: null } : c)))
      return
    }
    const targetProjectId = projectId
    const start = Math.max(1, node.line_start ?? 1)
    const end = Math.min(start + 24, node.line_end ?? start + 18)
    window.nexgraph.graph
      .code(targetProjectId, node.file, start, end)
      .then((slice) => {
        if (!mountedRef.current || projectIdRef.current !== targetProjectId) return
        setCards((cur) =>
          cur.map((c) => (c.node.id === node.id ? { ...c, loading: false, code: slice.text, startLine: slice.start, error: null } : c))
        )
      })
      .catch(() => {
        if (!mountedRef.current || projectIdRef.current !== targetProjectId) return
        setCards((cur) =>
          cur.map((c) => (c.node.id === node.id ? { ...c, loading: false, code: null, error: msg('Không đọc được mã nguồn.') } : c))
        )
      })
  }, [projectId])

  useEffect(() => {
    setCapNotice(null)
    const initial: CardRecord = {
      node: seedNode,
      code: null,
      startLine: Math.max(1, seedNode.line_start ?? 1),
      loading: true,
      error: null,
      callees: calleesForNode(seedNode.id, nodesRef.current, edgesRef.current),
      pos: { x: 0, y: 0 }
    }
    setCards([initial])
    setCardEdges([])
    loadCodeForCard(seedNode)
  }, [seedNode, loadCodeForCard])

  const closeCard = useCallback((nodeId: string) => {
    setCapNotice(null)
    setCards((cur) => cur.filter((c) => c.node.id !== nodeId))
    setCardEdges((cur) => cur.filter((e) => e.source !== nodeId && e.target !== nodeId))
  }, [])

  const openCallee = useCallback(
    async (callee: CodeCardCallee, sourceId: string) => {
      const current = cardsRef.current
      if (current.some((c) => c.node.id === callee.targetId)) {
        setCardEdges((cur) =>
          cur.some((e) => e.source === sourceId && e.target === callee.targetId)
            ? cur
            : [...cur, { source: sourceId, target: callee.targetId, type: callee.edgeType }]
        )
        return
      }
      if (current.length >= MAX_CODE_CARDS) {
        setCapNotice(msg('Đã đạt tối đa {max} thẻ mã cùng lúc — đóng bớt một thẻ để mở thêm.', { max: MAX_CODE_CARDS }))
        return
      }
      setCapNotice(null)

      const targetProjectId = projectId
      let targetNode = callee.targetNode ?? nodesRef.current.get(callee.targetId)
      let extraEdges: GraphEdgeWithEvidence[] = edgesRef.current
      if (window.nexgraph?.graph?.neighbors) {
        try {
          const hood = await window.nexgraph.graph.neighbors(targetProjectId, { node: callee.targetId, depth: 1, limit: 40 })
          if (!mountedRef.current || projectIdRef.current !== targetProjectId) return
          for (const n of hood.nodes) nodesRef.current.set(n.id, n)
          targetNode = nodesRef.current.get(callee.targetId) ?? targetNode
          extraEdges = [...edgesRef.current, ...hood.edges]
        } catch {
          if (!mountedRef.current || projectIdRef.current !== targetProjectId) return
          // Dùng thông tin tối thiểu nếu không tải thêm được láng giềng.
        }
      }
      const resolved: GraphNode = targetNode ?? {
        id: callee.targetId,
        kind: 'function',
        label: callee.targetLabel,
        qualified_name: callee.targetLabel,
        language: null,
        file: null,
        line_start: null,
        line_end: null,
        is_test: false,
        origin: 'ast',
        signature: null,
        community: null
      }

      setCards((cur) => {
        if (cur.some((c) => c.node.id === resolved.id)) return cur
        if (cur.length >= MAX_CODE_CARDS) {
          setCapNotice(msg('Đã đạt tối đa {max} thẻ mã cùng lúc — đóng bớt một thẻ để mở thêm.', { max: MAX_CODE_CARDS }))
          return cur
        }
        const sourceCard = cur.find((c) => c.node.id === sourceId)
        const pos = adjacentCardPosition(sourceCard?.pos ?? { x: 0, y: 0 }, cur.map((c) => c.pos))
        return [
          ...cur,
          {
            node: resolved,
            code: null,
            startLine: Math.max(1, resolved.line_start ?? 1),
            loading: true,
            error: null,
            callees: calleesForNode(resolved.id, nodesRef.current, extraEdges),
            pos
          }
        ]
      })
      setCardEdges((cur) =>
        cur.some((e) => e.source === sourceId && e.target === resolved.id)
          ? cur
          : [...cur, { source: sourceId, target: resolved.id, type: callee.edgeType }]
      )
      loadCodeForCard(resolved)
    },
    [projectId, loadCodeForCard]
  )

  const autoArrange = useCallback(() => {
    setCards((cur) => {
      const positions = autoArrangeCodeCards(
        cur.map((c) => c.node.id),
        cardEdges
      )
      return cur.map((c) => ({ ...c, pos: positions[c.node.id] ?? c.pos }))
    })
  }, [cardEdges])

  const computedNodes = useMemo<Node<CodeCardData>[]>(
    () =>
      cards.map((c) => ({
        id: c.node.id,
        type: 'codeCard',
        position: c.pos,
        data: {
          node: c.node,
          code: c.code,
          startLine: c.startLine,
          loading: c.loading,
          error: c.error,
          callees: c.callees,
          onOpenCallee: (callee, src) => { void openCallee(callee, src) },
          onCloseCard: closeCard,
          onOpenCode
        }
      })),
    [cards, openCallee, closeCard, onOpenCode]
  )

  const computedEdges = useMemo<Edge[]>(
    () =>
      cardEdges.map((e) =>
        dotEdge({
          id: `${e.source}->${e.target}`,
          source: e.source,
          target: e.target,
          label: e.type,
          strong: true
        })
      ),
    [cardEdges]
  )

  const [rfNodes, setRfNodes, onNodesChange] = useNodesState<Node<CodeCardData>>(computedNodes)
  const [rfEdges, setRfEdges, onEdgesChange] = useEdgesState<Edge>(computedEdges)

  useEffect(() => { setRfNodes(computedNodes) }, [computedNodes, setRfNodes])
  useEffect(() => { setRfEdges(computedEdges) }, [computedEdges, setRfEdges])

  return (
    <div className="code-card-board" role="region" aria-label={tr('Thẻ mã tương tác')}>
      <div className="code-card-toolbar">
        <span className="code-card-count muted small">
          {tr('{count}/{max} thẻ mã', { count: cards.length, max: MAX_CODE_CARDS })}
        </span>
        <button type="button" onClick={autoArrange} disabled={cards.length < 2}>
          {tr('Tự sắp xếp')}
        </button>
        <button type="button" onClick={onClose}>
          {tr('Quay lại đồ thị')}
        </button>
      </div>
      {capNotice && (
        <p role="status" className="code-card-cap-notice inline-message warning">
          {msgText(capNotice)}
        </p>
      )}
      <ReactFlow
        className="dot-graph code-card-flow"
        colorMode={theme}
        nodes={rfNodes}
        edges={rfEdges}
        nodeTypes={codeCardNodeTypes}
        edgeTypes={dotEdgeTypes}
        onNodesChange={onNodesChange}
        onEdgesChange={onEdgesChange}
        onNodeDragStop={(_, dragged) => {
          setCards((cur) => cur.map((c) => (c.node.id === dragged.id ? { ...c, pos: dragged.position } : c)))
        }}
        onNodeClick={(_, n) => {
          const found = cards.find((c) => c.node.id === n.id)
          if (found) onSelectNode?.(found.node)
        }}
        nodesDraggable
        minZoom={0.25}
        proOptions={{ hideAttribution: true }}
      >
        <Background />
        <Controls showInteractive={false} aria-label={tr('Điều khiển thẻ mã')} />
      </ReactFlow>
    </div>
  )
}
