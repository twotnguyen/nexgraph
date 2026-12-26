import { useCallback, useEffect, useMemo, useState } from 'react'
import type { ImportCycles } from '@nexgraph/contracts/graph-types'
import { tr, vi } from '../../i18n/strings'
import { useLocale } from '../../shared/lib/locale'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import './CyclesPopover.css'

export type CycleDependencyKind = 'runtime' | 'type_only' | 'deferred' | 'unknown'

export interface CycleEdgeDetail {
  edge_id?: number
  source: string
  target: string
  source_node_id?: string
  target_node_id?: string
  type?: string
  subtype?: string | null
  dependency_kind?: CycleDependencyKind
  file?: string | null
  line?: number | null
  col?: number | null
  missing_reason?: string | null
  breaks_scc?: boolean
  cycles_broken?: number
  reason?: string | null
}

export interface SimpleCycleDetail {
  node_chain: string[]
  edge_chain: CycleEdgeDetail[]
  length: number
  has_type_only?: boolean
  has_deferred?: boolean
}

export interface ExtendedCycleItem {
  files: string[]
  members?: string[]
  size: number
  node_chain?: string[]
  edge_chain?: CycleEdgeDetail[]
  edges?: CycleEdgeDetail[]
  simple_cycles?: SimpleCycleDetail[]
  cut_candidates?: CycleEdgeDetail[]
}

export interface ExtendedImportCycles extends ImportCycles {
  cycles: ExtendedCycleItem[]
  is_partial?: boolean
  partial_scan?: boolean
  partial_reasons?: string[]
  status?: string
  summary?: string
}

interface Props {
  data: ExtendedImportCycles
  active: number | null
  onPick: (index: number | null) => void
  projectId?: string
  onOpenCode?: (file: string, line: number) => void
  onOpenNode?: (nodeId: string) => void
  onSimulationChange?: (excludedEdgeKeys: string[]) => void
  onClose?: () => void
}

const breakable = (file: string) =>
  file.split('/').flatMap((part, idx, arr) => (idx < arr.length - 1 ? [`${part}/`, <wbr key={arr.slice(0, idx + 1).join('/')} />] : [part]))

const baseName = (file: string): string => file.split('/').pop() ?? file

const edgeKey = (e: Pick<CycleEdgeDetail, 'edge_id' | 'source' | 'target'>): string =>
  e.edge_id != null ? `id:${e.edge_id}` : `${e.source}->${e.target}`

function hasCycleInEdges(edges: CycleEdgeDetail[]): boolean {
  const nodes = new Set<string>()
  const adj = new Map<string, string[]>()
  for (const e of edges) {
    nodes.add(e.source)
    nodes.add(e.target)
    const list = adj.get(e.source) ?? []
    list.push(e.target)
    adj.set(e.source, list)
  }
  const index = new Map<string, number>()
  const low = new Map<string, number>()
  const onStack = new Set<string>()
  const stack: string[] = []
  let counter = 0

  const visit = (v: string): boolean => {
    index.set(v, counter)
    low.set(v, counter)
    counter += 1
    stack.push(v)
    onStack.add(v)
    for (const w of adj.get(v) ?? []) {
      if (!index.has(w)) {
        if (visit(w)) return true
        low.set(v, Math.min(low.get(v) ?? counter, low.get(w) ?? counter))
      } else if (onStack.has(w)) {
        low.set(v, Math.min(low.get(v) ?? counter, index.get(w) ?? counter))
      }
    }
    if (low.get(v) === index.get(v)) {
      const comp: string[] = []
      while (stack.length > 0) {
        const w = stack.pop()
        if (w === undefined) break
        onStack.delete(w)
        comp.push(w)
        if (w === v) break
      }
      if (comp.length >= 2) return true
    }
    return false
  }

  for (const n of nodes) {
    if (!index.has(n) && visit(n)) return true
  }
  return false
}

function kindLabel(kind?: CycleDependencyKind): string {
  switch (kind) {
    case 'type_only':
      return tr('Chỉ kiểu (type-only)')
    case 'deferred':
      return tr('Trì hoãn')
    case 'runtime':
      return tr('Runtime')
    default:
      return tr('Chưa rõ')
  }
}

function cycleEdgesOf(c: ExtendedCycleItem): { edges: CycleEdgeDetail[]; isLegacyFallback: boolean } {
  if (c.edges && c.edges.length > 0) return { edges: c.edges, isLegacyFallback: false }
  if (c.edge_chain && c.edge_chain.length > 0) return { edges: c.edge_chain, isLegacyFallback: false }
  if (c.files.length >= 2) {
    return {
      edges: c.files.map((fromFile, idx) => ({
        source: fromFile,
        target: c.files[(idx + 1) % c.files.length],
        dependency_kind: 'unknown' as const
      })),
      isLegacyFallback: true
    }
  }
  return { edges: [], isLegacyFallback: true }
}

export function CyclesPopover({ data, active, onPick, projectId, onOpenCode, onOpenNode, onSimulationChange, onClose }: Props) {
  useLocale()
  const [hiddenEdges, setHiddenEdges] = useState<Set<string>>(() => new Set())
  const [missingNotice, setMissingNotice] = useState<{ label: string; reason: Message; file?: string | null } | null>(null)

  useEffect(() => {
    void projectId
    void data
    setHiddenEdges(new Set())
    setMissingNotice(null)
    onSimulationChange?.([])
  }, [projectId, data, onSimulationChange])

  useEffect(() => {
    if (!onClose) return
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  const toggleSimEdge = useCallback(
    (edge: CycleEdgeDetail) => {
      const key = edgeKey(edge)
      setHiddenEdges((prev) => {
        const next = new Set(prev)
        if (next.has(key)) next.delete(key)
        else next.add(key)
        onSimulationChange?.([...next])
        return next
      })
    },
    [onSimulationChange]
  )

  const resetSimulation = useCallback(() => {
    setHiddenEdges(new Set())
    onSimulationChange?.([])
  }, [onSimulationChange])

  const jumpToEdge = useCallback(
    async (edge: CycleEdgeDetail, isLegacyFallback: boolean) => {
      const label = `${edge.source} → ${edge.target}`
      if (!isLegacyFallback) {
        if (edge.file && edge.line != null && edge.line > 0) {
          setMissingNotice(null)
          if (onOpenCode) {
            onOpenCode(edge.file, edge.line)
          } else {
            onOpenNode?.(edge.source_node_id ?? `${edge.file}#file`)
          }
          return
        }
        setMissingNotice({
          label,
          reason: edge.missing_reason
            ? msg(edge.missing_reason)
            : msg('Cạnh này chưa có vị trí file:line nguồn gốc trong đồ thị (không bịa số dòng).'),
          file: edge.file ?? null
        })
        return
      }

      if (!onOpenCode) {
        onOpenNode?.(`${edge.source}#file`)
        return
      }
      if (projectId && window.nexgraph?.graph?.archEvidence) {
        try {
          const items = await window.nexgraph.graph.archEvidence(projectId, `file:${edge.source}`, `file:${edge.target}`, 5)
          const match = items.find((item) => item.file === edge.source && item.line > 0) ?? items[0]
          if (match) {
            setMissingNotice(null)
            onOpenCode(match.file, match.line)
            return
          }
        } catch {
          // Rơi sạch về mở đầu tệp nguồn nếu không tra được dòng import cụ thể.
        }
      }
      setMissingNotice(null)
      onOpenCode(edge.source, 1)
    },
    [projectId, onOpenCode, onOpenNode]
  )

  const simActive = hiddenEdges.size > 0
  const isPartial = Boolean(data.is_partial ?? data.partial_scan)

  const simulatedCycles = useMemo(() => {
    return data.cycles.map((c) => {
      const { edges, isLegacyFallback } = cycleEdgesOf(c)
      const visibleEdges = edges.filter((e) => !hiddenEdges.has(edgeKey(e)))
      const stillHasCycle = simActive ? hasCycleInEdges(visibleEdges) : true
      return { cycle: c, edges, visibleEdges, isLegacyFallback, stillHasCycle }
    })
  }, [data.cycles, hiddenEdges, simActive])

  const remainingCycleCount = simulatedCycles.filter((item) => item.stillHasCycle).length

  return (
    <div role="dialog" aria-label={vi.map.cycles(data.total)} className="cycles-popover">
      {onClose && (
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8, padding: '4px 6px 6px', borderBottom: '1px solid var(--color-border)', marginBottom: 6 }}>
          <strong className="small">{vi.map.cycles(data.total)}</strong>
          <button
            type="button"
            aria-label={tr('Đóng danh sách vòng phụ thuộc')}
            style={{ width: 'auto', padding: '1px 7px', fontSize: 14, lineHeight: 1.2 }}
            onClick={onClose}
          >
            ×
          </button>
        </div>
      )}
      {isPartial && data.total === 0 && (
        <div className="cycles-partial-banner" role="status">
          <span>
            {data.summary ??
              tr('Chưa phát hiện chu trình trong phần đã quét; đồ thị mới quét một phần nên không thể khẳng định không có chu trình.')}
          </span>
        </div>
      )}

      {simActive && (
        <div className="cycles-sim-banner" role="status">
          <span>
            {remainingCycleCount === 0
              ? tr('Mô phỏng: đã hết vòng phụ thuộc khi ẩn {n} cạnh (không sửa graph.db).', { n: hiddenEdges.size })
              : tr('Mô phỏng đang bật: ẩn {n} cạnh (không sửa graph.db) · còn {m} vòng.', {
                  n: hiddenEdges.size,
                  m: remainingCycleCount
                })}
          </span>
          <button type="button" className="cycle-sim-btn" onClick={resetSimulation}>
            {tr('Tắt mô phỏng')}
          </button>
        </div>
      )}

      {missingNotice && (
        <div className="cycles-missing-notice" role="status">
          <span>
            <strong>{missingNotice.label}:</strong> {msgText(missingNotice.reason)}
          </span>
          {missingNotice.file && onOpenCode && (
            <button
              type="button"
              className="cycle-sim-btn"
              onClick={() => {
                if (missingNotice.file) onOpenCode(missingNotice.file, 1)
              }}
            >
              {tr('Mở đầu tệp')}
            </button>
          )}
        </div>
      )}

      <ul>
        {simulatedCycles.map(({ cycle: c, edges, isLegacyFallback, stillHasCycle }, i) => {
          const chain =
            c.node_chain && c.node_chain.length >= 2
              ? c.node_chain
              : c.files.length > 0
                ? [...c.files, c.files[0]]
                : []
          const isExpanded = active === i
          const cuts = c.cut_candidates ?? []
          const simples = c.simple_cycles ?? []
          return (
            <li key={`${i}:${c.files.join('>')}`} className={isExpanded ? 'is-active' : undefined}>
              <button type="button" aria-pressed={isExpanded} onClick={() => onPick(isExpanded ? null : i)}>
                <b className="cycle-title">
                  {vi.map.cycleItem(c.size)}
                  {simActive && !stillHasCycle ? ` · ${tr('Đã hết vòng (mô phỏng)')}` : ''}
                </b>
                <span className="mono muted cycle-files cycle-chain">
                  {chain.map((f, idx) => (
                    <span key={`${idx}:${f}`}>
                      {idx > 0 ? ' → ' : ''}
                      {breakable(f)}
                    </span>
                  ))}
                </span>
              </button>
              <p className="muted small cycle-explain">
                {tr('Chuỗi phụ thuộc khép kín theo hướng cạnh thật; bấm cạnh để mở file:line hoặc ẩn thử trong mô phỏng.')}
              </p>

              {simples.length > 1 && (
                <ul className="cycle-simple-list" aria-label={tr('Các chu trình đơn trong cụm')}>
                  {simples.map((sc, sIdx) => (
                    <li key={`${sIdx}:${sc.node_chain.join('>')}`} className="mono muted">
                      {sc.node_chain.map(baseName).join(' → ')}
                      {sc.has_type_only ? ` (${tr('có type-only')})` : ''}
                    </li>
                  ))}
                </ul>
              )}

              {edges.length > 0 && (
                <div className="cycle-edges-list" role="group" aria-label={tr('Nhảy tới dòng import trong vòng')}>
                  {edges.map((edge, eIdx) => {
                    const key = edgeKey(edge)
                    const isHidden = hiddenEdges.has(key)
                    const locSuffix = edge.file && edge.line != null ? ` · ${baseName(edge.file)}:${edge.line}` : ''
                    return (
                      <div key={`${eIdx}:${key}`} className={`cycle-edge-row${isHidden ? ' is-hidden-sim' : ''}`}>
                        <button
                          type="button"
                          className="link small mono cycle-jump-btn"
                          title={`${edge.source} → ${edge.target}${locSuffix}`}
                          onClick={() => void jumpToEdge(edge, isLegacyFallback)}
                        >
                          <span>{`${baseName(edge.source)} → ${baseName(edge.target)}${locSuffix}`}</span>
                          {edge.dependency_kind && (
                            <span className={`cycle-kind-pill is-${edge.dependency_kind}`}>
                              {kindLabel(edge.dependency_kind)}
                            </span>
                          )}
                        </button>
                        <button
                          type="button"
                          className="cycle-sim-btn"
                          aria-pressed={isHidden}
                          aria-label={
                            isHidden
                              ? tr('Hiện lại cạnh {src} → {dst}', { src: baseName(edge.source), dst: baseName(edge.target) })
                              : tr('Ẩn thử cạnh {src} → {dst}', { src: baseName(edge.source), dst: baseName(edge.target) })
                          }
                          onClick={() => toggleSimEdge(edge)}
                        >
                          {isHidden ? tr('Hiện lại') : tr('Ẩn thử')}
                        </button>
                      </div>
                    )
                  })}
                </div>
              )}

              {cuts.length > 0 && (
                <div className="cycle-cuts" role="region" aria-label={tr('Đề xuất điểm cắt vòng')}>
                  <b className="small">{tr('Điểm cắt ưu tiên')}</b>
                  {cuts.slice(0, 2).map((cut, cIdx) => {
                    const key = edgeKey(cut)
                    const isHidden = hiddenEdges.has(key)
                    return (
                      <div key={`${cIdx}:${key}`} className="cycle-edge-row">
                        <span className="small muted">
                          {`${baseName(cut.source)} → ${baseName(cut.target)}`} ({kindLabel(cut.dependency_kind)})
                          {cut.reason ? ` — ${cut.reason}` : ''}
                        </span>
                        <button
                          type="button"
                          className="cycle-sim-btn"
                          aria-pressed={isHidden}
                          onClick={() => toggleSimEdge(cut)}
                        >
                          {isHidden ? tr('Hiện lại') : tr('Ẩn thử')}
                        </button>
                      </div>
                    )
                  })}
                </div>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
