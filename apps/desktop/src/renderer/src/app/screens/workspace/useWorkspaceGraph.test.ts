// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GraphEdge, GraphNode } from '@nexgraph/contracts/graph-types'
import { installNexgraph } from '../../../test-utils'
import { setLocale } from '../../../shared/lib/locale'
import { msgText } from '../../../shared/lib/messages'
import { ESCAPE_PRIORITY, pushEscapeLayer } from '../../../shared/lib/escapeStack'
import { useWorkspaceGraph } from './useWorkspaceGraph'

const makeNode = (id: string): GraphNode => ({
  id,
  kind: 'function',
  label: id,
  qualified_name: id,
  language: 'typescript',
  file: `${id}.ts`,
  line_start: 1,
  line_end: 2,
  is_test: false,
  origin: 'ast',
  signature: null,
  community: null
})

const makeEdge = (id: number, source: string, target: string): GraphEdge => ({
  id,
  source,
  target,
  type: 'CALLS',
  subtype: null,
  confidence: 'EXTRACTED',
  confidence_score: 1,
  origin: 'ast',
  evidence: null
})

describe('useWorkspaceGraph G014 B04', () => {
  afterEach(() => setLocale('vi'))

  it('findPath truyền alternatives: 5 và gộp đủ cạnh/nút + đếm số đường thay thế', async () => {
    const nA = makeNode('A')
    const nB = makeNode('B')
    const nC = makeNode('C')
    const nD = makeNode('D')
    const e1 = makeEdge(1, 'A', 'B')
    const e2 = makeEdge(2, 'B', 'D')
    const e3 = makeEdge(3, 'A', 'C')
    const e4 = makeEdge(4, 'C', 'D')

    const paths = vi.fn(async () => ({
      nodes: [nA, nB, nC, nD],
      edges: [e1, e2, e3, e4],
      unconnected: [],
      confidence: { level: 'EXTRACTED' as const, score: null, hop: 1 },
      paths: [
        { source: 'A', target: 'D', node_ids: ['A', 'B', 'D'], edge_ids: [1, 2], edges: [e1, e2], hops: 2 },
        { source: 'A', target: 'D', node_ids: ['A', 'C', 'D'], edge_ids: [3, 4], edges: [e3, e4], hops: 2 }
      ]
    }))

    installNexgraph({ graph: { paths } })

    const setTab = vi.fn()
    const setPanel = vi.fn()
    const nextOpenSeq = vi.fn(() => 1)
    const setFeedback = vi.fn()

    const { result } = renderHook(() =>
      useWorkspaceGraph({
        projectId: 'p1',
        hidden: false,
        tab: 'graph',
        setTab,
        setPanel,
        nextOpenSeq,
        setFeedback
      })
    )

    await act(async () => {
      await result.current.findPath(nA, nD)
    })

    expect(paths).toHaveBeenCalledWith('p1', ['A', 'D'], {
      maxHops: 4,
      directed: true,
      alternatives: 5
    })
    expect(result.current.overlay?.nodes.map((n) => n.id)).toEqual(['A', 'B', 'C', 'D'])
    expect(result.current.overlay?.edges.map((e) => e.id)).toEqual([1, 2, 3, 4])
    expect(msgText(result.current.notice)).toBe('Tìm thấy 2 đường đi · 4 cạnh · tin cậy: trích từ mã')
  })

  it('useEscapeLayer(OVERLAY) huỷ pathFrom/overlay nhưng nhường lớp DIALOG cao hơn trước', () => {
    installNexgraph()
    const { result } = renderHook(() =>
      useWorkspaceGraph({
        projectId: 'p1',
        hidden: false,
        tab: 'graph',
        setTab: vi.fn(),
        setPanel: vi.fn(),
        nextOpenSeq: vi.fn(() => 1),
        setFeedback: vi.fn()
      })
    )

    act(() => {
      result.current.setPathFrom(makeNode('A'))
    })
    expect(result.current.pathFrom?.id).toBe('A')

    const onDialogClose = vi.fn()
    const popDialog = pushEscapeLayer(ESCAPE_PRIORITY.DIALOG, () => {
      onDialogClose()
      popDialog()
    })

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(onDialogClose).toHaveBeenCalledOnce()
    expect(result.current.pathFrom?.id).toBe('A')

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }))
    })
    expect(result.current.pathFrom).toBeNull()
  })
})
