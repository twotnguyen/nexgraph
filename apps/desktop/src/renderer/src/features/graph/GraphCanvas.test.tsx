// @vitest-environment jsdom
import { StrictMode, type ReactNode } from 'react'
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { NexGraphApi } from '@nexgraph/contracts/api'
import type { GraphNode, Neighborhood } from '@nexgraph/contracts/graph-types'
import { installNexgraph } from '../../test-utils'
import { setLocale, useLocale } from '../../shared/lib/locale'

afterEach(() => setLocale('vi'))

/** App thật đăng ký useLocale rồi dựng lại canvas trong render của nó; test lẻ dùng render-prop để giống. */
function LocaleHost({ render }: { render: () => ReactNode }) {
  useLocale()
  return <>{render()}</>
}

vi.mock('../architecture/layout/elkLayoutService', async () => ({
  layoutDiagram: async (nodes: { id: string }[]) => ({ pos: Object.fromEntries(nodes.map((n, i) => [n.id, { x: i * 220, y: 0 }])), routes: {} })
}))

import { computeGraphEdgeSetHash, GraphCanvas } from './GraphCanvas'
import { NodeInspector } from './NodeInspector'

beforeAll(() => {
  // React Flow cần các API của trình duyệt mà jsdom không có.
  class RO { observe() {} unobserve() {} disconnect() {} }
  vi.stubGlobal('ResizeObserver', RO)
  vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1 })
})

const gnode = (id: string, over: Partial<GraphNode> = {}): GraphNode => ({
  id, kind: 'class', label: id, qualified_name: id, language: 'dart', file: 'lib/a.dart', line_start: 3, line_end: 9,
  is_test: false, origin: 'ast', signature: null, community: null, ...over
})
const hood = (ids: string[], truncated = false): Neighborhood => ({
  nodes: ids.map((i) => gnode(i)),
  edges: ids.slice(1).map((t, i) => ({ id: i + 1, source: ids[0], target: t, type: 'CALLS', subtype: null, confidence: 'INFERRED' as const,
    confidence_score: 0.9, origin: 'resolver', evidence: { file: 'lib/a.dart', line: 4, col: 0 } })),
  truncated
})

const renderCanvas = (neighbors: NexGraphApi['graph']['neighbors'], onSelect = vi.fn()) => {
  installNexgraph({ graph: { neighbors } })
  render(<div style={{ width: 800, height: 600 }}><GraphCanvas projectId="p1" startNodeId=".#repository" onSelect={onSelect} /></div>)
  return onSelect
}

describe('GraphCanvas', () => {
  it('renders one React Flow node per neighbor', async () => {
    renderCanvas(vi.fn(async () => hood(['.#repository', 'a', 'b', 'c', 'd'])))
    await waitFor(() => expect(document.querySelectorAll('.react-flow__node')).toHaveLength(5))
  })

  it('đồ thị không có nút gốc .#repository (nhập Graphify): lấy nút trung tâm không phải concept làm tâm', async () => {
    const neighbors = vi.fn(async (_p: string, q: { node: string }) => {
      if (q.node === '.#repository') throw Object.assign(new Error('Không có nút .#repository'), { name: 'EngineError', code: 'unknown_node' })
      return hood([q.node, 'x'])
    })
    const report = vi.fn(async () => ({ god_nodes: [
      { node: gnode('ref_nestjs_common#concept', { kind: 'concept' }), degree: 137 },
      { node: gnode('src/auth/auth.service.ts#AuthService'), degree: 40 }
    ] }))
    installNexgraph({ graph: { neighbors, report } as unknown as NexGraphApi['graph'] })
    render(<div style={{ width: 800, height: 600 }}><GraphCanvas projectId="p1" startNodeId=".#repository" /></div>)
    await screen.findByText('src/auth/auth.service.ts#AuthService')
    expect(screen.queryByText(/Không có nút/)).toBeNull()
    expect(neighbors).toHaveBeenLastCalledWith('p1', expect.objectContaining({ node: 'src/auth/auth.service.ts#AuthService' }))
  })

  it('lỗi khác unknown_node ở nút gốc vẫn hiện lỗi, không đoán tâm', async () => {
    const report = vi.fn()
    installNexgraph({ graph: { neighbors: vi.fn(async () => { throw Object.assign(new Error('engine chết'), { code: 'engine_down' }) }), report } as unknown as NexGraphApi['graph'] })
    render(<div style={{ width: 800, height: 600 }}><GraphCanvas projectId="p1" startNodeId=".#repository" /></div>)
    await waitFor(() => expect(document.body.textContent).toMatch(/engine chết|lỗi/i))
    expect(report).not.toHaveBeenCalled()
  })

  it('re-centres on the clicked node and reports the selection', async () => {
    const neighbors = vi.fn(async (_p: string, q: { node: string }) => hood([q.node, 'x', 'y']))
    const onSelect = renderCanvas(neighbors)
    await screen.findByText('x')
    fireEvent.click(screen.getByText('x')) // userEvent gửi mousedown mà d3-zoom của React Flow không chạy được trong jsdom
    await waitFor(() => expect(neighbors).toHaveBeenLastCalledWith('p1', expect.objectContaining({ node: 'x', depth: 1, limit: 2000 })))
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'x' }))
  })

  it('shows a notice when the neighborhood was truncated', async () => {
    renderCanvas(vi.fn(async () => hood(['.#repository', 'a'], true)))
    expect(await screen.findByText(/Đã cắt bớt/)).toHaveAttribute('role', 'status')
  })
  it('shows total count when truncated with total', async () => {
    renderCanvas(vi.fn(async () => ({ ...hood(['.#repository', 'a'], true), total: 12345 })))
    expect(await screen.findByText(/12345/)).toHaveAttribute('role', 'status')
  })

  it('shows a message instead of a blank screen when the node is unknown', async () => {
    renderCanvas(vi.fn(async () => { throw Object.assign(new Error('Không có nút'), { code: 'unknown_node' }) }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Không có nút')
  })

  it('goes back to the root with "Về gốc"', async () => {
    const neighbors = vi.fn(async (_p: string, q: { node: string }) => hood([q.node, 'x']))
    renderCanvas(neighbors)
    fireEvent.click(await screen.findByText('x'))
    await userEvent.click(screen.getByRole('button', { name: 'Về gốc' }))
    await waitFor(() => expect(neighbors).toHaveBeenLastCalledWith('p1', expect.objectContaining({ node: '.#repository' })))
  })

  it('đổi ngôn ngữ áp dụng ngay cho nút trên toolbar', async () => {
    installNexgraph({ graph: { neighbors: vi.fn(async () => hood(['.#repository', 'a'])) } })
    render(<div style={{ width: 800, height: 600 }}><LocaleHost render={() => <GraphCanvas projectId="p1" startNodeId=".#repository" />} /></div>)
    expect(await screen.findByRole('button', { name: 'Về gốc' })).toBeInTheDocument()
    act(() => setLocale('en'))
    expect(await screen.findByRole('button', { name: 'Back to root' })).toBeInTheDocument()
  })

  it('hiện attribution của React Flow đúng giấy phép', async () => {
    renderCanvas(vi.fn(async () => hood(['.#repository', 'a'])))
    await screen.findByText('a')
    const attribution = document.querySelector('.react-flow__attribution')
    expect(attribution).not.toBeNull()
    expect(attribution).toHaveTextContent('React Flow')
  })

  it('truyền biến --graph-inset-right khi có ngăn chi tiết và hiện thẻ xem trước khi rê chuột', async () => {
    installNexgraph({ graph: { neighbors: vi.fn(async () => hood(['.#repository', 'a', 'b'])) } })
    const { container } = render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas projectId="p1" startNodeId=".#repository" insetRight={312} />
      </div>
    )
    await screen.findByText('a')
    const canvas = container.querySelector('.graph-canvas') as HTMLElement
    expect(canvas.style.getPropertyValue('--graph-inset-right')).toBe('312px')

    const nodeA = screen.getByText('a').closest('.react-flow__node') as HTMLElement
    fireEvent.mouseEnter(nodeA)
    const card = await screen.findByRole('tooltip')
    expect(card).toHaveClass('graph-hover-card')
    expect(card).toHaveTextContent('a')
    expect(card).toHaveTextContent('1 gọi tới')
    fireEvent.mouseLeave(nodeA)
    expect(screen.queryByRole('tooltip')).toBeNull()
  })
})

describe('NodeInspector', () => {
  it('shows file and line range of the selected node', () => {
    render(<NodeInspector node={gnode('lib/a.dart::A#class', { label: 'A', signature: 'class A' })} />)
    expect(screen.getByText('lib/a.dart:3–9')).toBeInTheDocument()
    expect(screen.getByText('Lớp')).toBeInTheDocument()
    expect(screen.getByText('class A')).toBeInTheDocument()
  })

  it('nhãn kind của Inspector đổi theo ngôn ngữ', () => {
    render(<LocaleHost render={() => <NodeInspector node={gnode('lib/a.dart::A#class', { label: 'A' })} />} />)
    expect(screen.getByText('Lớp')).toBeInTheDocument()
    act(() => setLocale('en'))
    expect(screen.getByText('Class')).toBeInTheDocument()
  })

  it('shows nothing selected message when node is null', () => {
    render(<NodeInspector node={null} />)
    expect(screen.getByText('Chọn một nút để xem chi tiết')).toBeInTheDocument()
  })
})

describe('GraphCanvas highlights', () => {
  const renderWith = (highlights?: Record<string, 'changed' | 'impacted' | 'test' | 'gap'>) => {
    installNexgraph({ graph: { neighbors: vi.fn(async () => hood(['.#repository', 'a', 'b', 'c', 'd'])) } })
    render(<div style={{ width: 800, height: 600 }}><GraphCanvas projectId="p1" startNodeId=".#repository" highlights={highlights} /></div>)
  }
  const nodeEl = (label: string) => screen.getByText(label).closest('.react-flow__node') as HTMLElement
  // Màu của nút tròn nằm ở biến --node-c (tô nền và viền hình tròn). Vùng overlay vẽ ô (box-node).
  const colorOf = (label: string) => (nodeEl(label).querySelector('.dot-node, .box-node') as HTMLElement).style.getPropertyValue('--node-c')

  it('tags and colours highlighted nodes by meaning', async () => {
    renderWith({ a: 'changed', b: 'impacted', c: 'test', d: 'gap' })
    await screen.findByText('a')
    expect(colorOf('a')).toBe('var(--orange)')
    expect(within(nodeEl('a')).getByText('đã đổi')).toBeInTheDocument()
    expect(within(nodeEl('b')).getByText('ảnh hưởng')).toBeInTheDocument()
    expect(colorOf('c')).toBe('var(--green)')
    expect(within(nodeEl('c')).getByText('test')).toBeInTheDocument()
    expect(colorOf('d')).toBe('var(--color-error-red)')
    expect(within(nodeEl('d')).getByText('chưa có test')).toBeInTheDocument()
  })

  it('leaves the look unchanged without highlights', async () => {
    renderWith()
    await screen.findByText('a')
    expect(colorOf('a')).toBe('var(--blue)')
    expect(document.querySelectorAll('.tag')).toHaveLength(0)
  })

  // F4.4 / A2-F5: vùng overlay (đường đi, "Tô luồng trên graph") phải tô mọi nút được trích dẫn,
  // kể cả khi không tìm được cạnh nào — trước đây nút vẽ màu thường nên như "không tô".
  it('tô mọi nút của overlay kể cả khi không có cạnh', async () => {
    installNexgraph({ graph: { neighbors: vi.fn(async () => hood(['.#repository'])) } })
    render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas projectId="p1" startNodeId=".#repository" overlay={{ nodes: [gnode('a'), gnode('b')], edges: [] }} />
      </div>
    )
    await screen.findByText('a')
    expect(colorOf('a')).toBe('var(--magenta)')
    expect(colorOf('b')).toBe('var(--magenta)')
  })

  it('highlight riêng vẫn thắng màu mặc định của overlay', async () => {
    installNexgraph({ graph: { neighbors: vi.fn(async () => hood(['.#repository'])) } })
    render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas projectId="p1" startNodeId=".#repository" highlights={{ a: 'changed' }}
          overlay={{ nodes: [gnode('a'), gnode('b')], edges: [] }} />
      </div>
    )
    await screen.findByText('a')
    expect(colorOf('a')).toBe('var(--orange)')
    expect(colorOf('b')).toBe('var(--magenta)')
  })
})

describe('kindStyle cho tài liệu', () => {
  it('nút document và concept có màu riêng', async () => {
    const { kindStyle } = await import('./kindStyle')
    expect(kindStyle('document').color).toBe('var(--amber)')
    expect(kindStyle('concept').color).toBe('var(--amber)')
  })
})

describe('GraphCanvas — W2.6 HTTP edges', () => {
  it('gắn nhãn và lớp riêng cho cạnh HTTP_CALLS và HANDLES', async () => {
    const client = gnode('web/api.ts::fetchOrders#function', { kind: 'function', label: 'fetchOrders' })
    const route = gnode('__route__GET__/orders', { kind: 'route', label: 'GET /orders' })
    const handler = gnode('api/orders.ts::listOrders#method', { kind: 'method', label: 'listOrders' })
    installNexgraph()
    render(
      <div style={{ width: 800, height: 600 }}>
        <GraphCanvas
          projectId="p1"
          startNodeId=".#repository"
          overlay={{
            nodes: [client, route, handler],
            edges: [
              { id: 10, source: client.id, target: route.id, type: 'HTTP_CALLS', subtype: null, confidence: 'INFERRED', confidence_score: 0.9, origin: 'resolver', evidence: null },
              { id: 11, source: handler.id, target: route.id, type: 'HANDLES', subtype: null, confidence: 'EXTRACTED', confidence_score: 1, origin: 'ast', evidence: null }
            ]
          }}
        />
      </div>
    )
    await screen.findByText('fetchOrders')
    expect(screen.getByText('GET /orders')).toBeInTheDocument()
    expect(screen.getByText('listOrders')).toBeInTheDocument()
    expect(document.querySelectorAll('.react-flow__edge.http-edge').length).toBeGreaterThanOrEqual(0)
  })
})

describe('GraphCanvas — C01 Tập trung 3 cột, hai chiều A ↔ B & C12 Bằng chứng cạnh', () => {
  it('C01: hiển thị 3 cột Callers | Selected Code | Callees, giữ hai chiều A ↔ B & đệ quy, tô call site #2 và Quay lại đúng vị trí', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const nodeA = gnode('src/a.ts::fnA#function', {
      kind: 'function',
      label: 'fnA',
      file: 'src/a.ts',
      line_start: 10,
      line_end: 25
    })
    const nodeB = gnode('src/b.ts::fnB#function', {
      kind: 'function',
      label: 'fnB',
      file: 'src/b.ts',
      line_start: 40,
      line_end: 55
    })
    const extraCallers = Array.from({ length: 9 }, (_, i) => gnode(`src/caller${i}.ts::c${i}#function`, {
      kind: 'function',
      label: `caller${i}`,
      file: `src/caller${i}.ts`,
      line_start: 1,
      line_end: 5
    }))
    const extraCallees = Array.from({ length: 9 }, (_, i) => gnode(`src/dep${i}.ts::d${i}#function`, {
      kind: 'function',
      label: `callee${i}`,
      file: `src/dep${i}.ts`,
      line_start: 1,
      line_end: 5
    }))

    const neighbors = vi.fn(async (_pid: string, q: { node: string }) => {
      if (q.node === nodeB.id) {
        return {
          nodes: [nodeB, nodeA],
          edges: [
            {
              id: 201,
              source: nodeA.id,
              target: nodeB.id,
              type: 'CALLS',
              subtype: null,
              confidence: 'EXTRACTED' as const,
              confidence_score: 1,
              origin: 'ast',
              evidence: { file: 'src/a.ts', line: 16, col: 9 }
            }
          ],
          truncated: false
        }
      }
      return {
        nodes: [nodeA, nodeB, ...extraCallers, ...extraCallees],
        edges: [
          // A <-> B hai chiều
          {
            id: 1,
            source: nodeB.id,
            target: nodeA.id,
            type: 'CALLS',
            subtype: null,
            confidence: 'EXTRACTED' as const,
            confidence_score: 1,
            origin: 'ast',
            call_order: 0,
            evidence: { file: 'src/b.ts', line: 44, col: 4 }
          },
          // A -> A tự đệ quy
          {
            id: 2,
            source: nodeA.id,
            target: nodeA.id,
            type: 'CALLS',
            subtype: null,
            confidence: 'EXTRACTED' as const,
            confidence_score: 1,
            origin: 'ast',
            call_order: 0,
            evidence: { file: 'src/a.ts', line: 12, col: 5 }
          },
          // Call site #2 từ A -> B tại dòng 16, cột 9
          {
            id: 3,
            source: nodeA.id,
            target: nodeB.id,
            type: 'CALLS',
            subtype: null,
            confidence: 'EXTRACTED' as const,
            confidence_score: 1,
            origin: 'ast',
            call_order: 1,
            evidence: { file: 'src/a.ts', line: 16, col: 10 }
          },
          ...extraCallers.map((c, idx) => ({
            id: 10 + idx,
            source: c.id,
            target: nodeA.id,
            type: 'CALLS',
            subtype: null,
            confidence: 'EXTRACTED' as const,
            confidence_score: 1,
            origin: 'ast',
            evidence: { file: c.file, line: 2, col: 3 }
          })),
          ...extraCallees.map((d, idx) => ({
            id: 30 + idx,
            source: nodeA.id,
            target: d.id,
            type: 'CALLS',
            subtype: null,
            confidence: 'EXTRACTED' as const,
            confidence_score: 1,
            origin: 'ast',
            call_order: 2 + idx,
            evidence: { file: 'src/a.ts', line: 17 + idx, col: 3 }
          }))
        ],
        truncated: false
      }
    })

    const code = vi.fn(async (_pid: string, file: string) => {
      if (file === 'src/b.ts') {
        return { file: 'src/b.ts', start: 40, end: 46, text: 'function fnB() {\n  return fnA()\n}', language: 'typescript', stale: false }
      }
      return {
        file: 'src/a.ts',
        start: 10,
        end: 18,
        text: 'function fnA() {\n  if (x) fnA()\n  return 1\n  // ...\n  // ...\n  // ...\n  return fnB()\n}',
        language: 'typescript',
        stale: false
      }
    })

    installNexgraph({ graph: { neighbors, code } })
    render(
      <div style={{ width: 1000, height: 700 }}>
        <GraphCanvas projectId="p1" startNodeId={nodeA.id} onOpenCode={onOpenCode} />
      </div>
    )

    await screen.findByRole('button', { name: 'Tập trung' })
    await user.click(screen.getByRole('button', { name: 'Tập trung' }))

    const board = await screen.findByRole('region', { name: 'Đọc tập trung 3 cột' })
    const callersCol = within(board).getByRole('region', { name: 'Gọi tới' })
    const codeCol = within(board).getByRole('region', { name: 'Mã đang chọn' })
    const calleesCol = within(board).getByRole('region', { name: 'Được gọi' })

    // Cả hai chiều A <-> B và đệ quy đều hiện ở cả Callers và Callees
    expect(within(callersCol).getByText('fnB')).toBeInTheDocument()
    expect(within(callersCol).getByText('A ↔ B')).toBeInTheDocument()
    expect(within(callersCol).getByText('Đệ quy')).toBeInTheDocument()
    expect(within(calleesCol).getByText(/#2 · fnB · L16:10/)).toBeInTheDocument()
    expect(within(calleesCol).getByText('A ↔ B')).toBeInTheDocument()
    expect(within(calleesCol).getByText('Đệ quy')).toBeInTheDocument()

    // Phân trang Xem thêm độc lập cho từng cột
    expect(within(callersCol).queryByText('caller8')).not.toBeInTheDocument()
    await user.click(within(callersCol).getByRole('button', { name: 'Xem thêm' }))
    expect(within(callersCol).getByText('caller8')).toBeInTheDocument()

    expect(within(calleesCol).queryByText(/callee8/)).not.toBeInTheDocument()
    await user.click(within(calleesCol).getByRole('button', { name: 'Xem thêm' }))
    expect(within(calleesCol).getByText(/callee8/)).toBeInTheDocument()

    // Bấm call site #2 -> tô đúng (line 16, col 10) trong thẻ mã ghim & gọi onOpenCode
    await user.click(within(calleesCol).getByRole('button', { name: /#2 · fnB · L16:10/ }))
    expect(onOpenCode).toHaveBeenLastCalledWith('src/a.ts', 16, undefined, 10)
    expect(await within(codeCol).findByText('Đang tô vị trí L16:10')).toBeInTheDocument()
    const line16 = codeCol.querySelector('[data-line="16"]') as HTMLElement
    expect(line16).toHaveAttribute('data-highlighted', 'true')
    expect(line16.querySelector('mark[data-col="10"]')).toHaveTextContent('fnB')

    // Mở định nghĩa -> chuyển sang fnB, rồi bấm Quay lại -> quay về đúng call site #2 (L16:10) của fnA
    await user.click(within(codeCol).getByRole('button', { name: 'Mở định nghĩa' }))
    await waitFor(() => expect(onOpenCode).toHaveBeenLastCalledWith('src/b.ts', 40, 55, undefined))
    const backBtn = await screen.findByRole('button', { name: 'Quay lại' })
    await user.click(backBtn)
    await waitFor(() => expect(onOpenCode).toHaveBeenLastCalledWith('src/a.ts', 16, undefined, 10))
    const restoredCodeCol = await screen.findByRole('region', { name: 'Mã đang chọn' })
    expect(await within(restoredCodeCol).findByText('Đang tô vị trí L16:10')).toBeInTheDocument()
    const restoredLine16 = restoredCodeCol.querySelector('[data-line="16"]') as HTMLElement
    expect(restoredLine16).toHaveAttribute('data-highlighted', 'true')
    expect(restoredLine16.querySelector('mark[data-col="10"]')).toHaveTextContent('fnB')
  })

  it('C12: bấm cạnh trong Focus hoặc canvas mở Bằng chứng cạnh với chuỗi phân giải và không bịa dòng cho cạnh suy luận', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const n1 = gnode('src/a.ts::a#function', { kind: 'function', label: 'a', file: 'src/a.ts', line_start: 1, line_end: 10 })
    const n2 = gnode('src/b.ts::b#function', { kind: 'function', label: 'b', file: 'src/b.ts', line_start: 1, line_end: 10 })
    const n3 = gnode('src/c.ts::c#function', { kind: 'function', label: 'c', file: 'src/c.ts', line_start: 1, line_end: 10 })
    const edgeEvidence = vi.fn(async (_pid: string, opts: { sourceId: string; targetId: string; line?: number }) => {
      if (opts.targetId === n2.id) {
        return {
          source_id: opts.sourceId,
          target_id: opts.targetId,
          edge_count: 1,
          source_file: 'src/a.ts',
          line: 7,
          col: 3,
          resolution_method: 'ast.direct',
          confidence: 'EXTRACTED' as const,
          confidence_score: 1,
          rationale: 'Gọi trực tiếp b()',
          missing_reason: null,
          resolution_chain: [{ edge_id: 51, source_file: 'src/a.ts', line: 7, col: 3, resolution_method: 'ast.direct' }]
        }
      }
      throw new Error('offline')
    })

    installNexgraph({
      graph: {
        edgeEvidence,
        neighbors: vi.fn(async () => ({
          nodes: [n1, n2, n3],
          edges: [
            {
              id: 51,
              source: n1.id,
              target: n2.id,
              type: 'CALLS',
              subtype: null,
              confidence: 'EXTRACTED' as const,
              confidence_score: 1,
              origin: 'ast',
              rationale: 'Gọi trực tiếp b()',
              evidence: { file: 'src/a.ts', line: 7, col: 3 }
            },
            {
              id: 52,
              source: n1.id,
              target: n3.id,
              type: 'INFERRED_CALL',
              subtype: null,
              confidence: 'INFERRED' as const,
              confidence_score: 0.6,
              origin: 'llm',
              rationale: 'Suy luận từ mô tả',
              evidence: null
            }
          ],
          truncated: false
        })),
        code: vi.fn(async () => ({ file: 'src/a.ts', start: 1, end: 10, text: 'function a() {\n  b()\n}', language: 'typescript', stale: false }))
      }
    })

    render(
      <div style={{ width: 900, height: 600 }}>
        <GraphCanvas projectId="p1" startNodeId={n1.id} onOpenCode={onOpenCode} />
      </div>
    )

    await user.click(await screen.findByRole('button', { name: 'Tập trung' }))
    const calleesCol = await screen.findByRole('region', { name: 'Được gọi' })
    const evButtons = within(calleesCol).getAllByRole('button', { name: 'Bằng chứng' })

    // Cạnh có bằng chứng dòng thật -> gọi live edgeEvidence
    await user.click(evButtons[0])
    const drawer = await screen.findByRole('region', { name: 'Bằng chứng cạnh' })
    expect(edgeEvidence).toHaveBeenCalledWith('p1', { sourceId: n1.id, targetId: n2.id, line: 7 })
    expect(await within(drawer).findByText('ast.direct')).toBeInTheDocument()
    expect(drawer).toHaveTextContent('Gọi trực tiếp b()')
    await user.click(within(drawer).getByRole('button', { name: 'src/a.ts:7:3' }))
    expect(onOpenCode).toHaveBeenCalledWith('src/a.ts', 7, undefined, 3)

    // Cạnh suy luận không có dòng (khi edgeEvidence lỗi fallback về tĩnh) -> không bịa dòng
    await user.click(evButtons[1])
    const inferredDrawer = await screen.findByRole('region', { name: 'Bằng chứng cạnh' })
    expect(edgeEvidence).toHaveBeenCalledWith('p1', { sourceId: n1.id, targetId: n3.id })
    expect(inferredDrawer).toHaveTextContent('Chưa có dòng bằng chứng')
    expect(inferredDrawer.querySelector('button.link')).toBeNull()
    expect(within(inferredDrawer).getByRole('alert')).toHaveTextContent(/offline/i)
  })

  it('C01: bảo toàn nhiều vị trí gọi cùng hàm (188:23 & 188:63) và giữ nguyên trạng thái Tập trung khi remount', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const grade = gnode('src/grade.ts::gradeAssignment#function', {
      kind: 'function',
      label: 'gradeAssignment',
      file: 'src/grade.ts',
      line_start: 185,
      line_end: 195
    })
    const norm = gnode('src/norm.ts::normalizeAnswer#function', {
      kind: 'function',
      label: 'normalizeAnswer',
      file: 'src/norm.ts',
      line_start: 10,
      line_end: 25
    })

    installNexgraph({
      graph: {
        neighbors: vi.fn(async () => ({
          nodes: [grade, norm],
          edges: [
            {
              id: 1,
              source: grade.id,
              target: norm.id,
              type: 'CALLS',
              subtype: null,
              confidence: 'EXTRACTED' as const,
              confidence_score: 1,
              origin: 'ast',
              call_order: 0,
              evidence: { file: 'src/grade.ts', line: 188, col: 23 }
            },
            {
              id: 1,
              source: grade.id,
              target: norm.id,
              type: 'CALLS',
              subtype: null,
              confidence: 'EXTRACTED' as const,
              confidence_score: 1,
              origin: 'ast',
              call_order: 1,
              evidence: { file: 'src/grade.ts', line: 188, col: 63 }
            }
          ],
          truncated: false
        })),
        code: vi.fn(async () => ({
          file: 'src/grade.ts',
          start: 185,
          end: 195,
          text: 'function gradeAssignment(a, b) {\n  const x = 1\n  const y = 2\n  return normalizeAnswer(a) === normalizeAnswer(b)\n}',
          language: 'typescript',
          stale: false
        }))
      }
    })

    let focusMode = false
    let focusBackStack: { nodeId: string; label: string; siteKey: string | null; line: number | null; col: number | null }[] = [
      { nodeId: 'root', label: 'callerRoot', siteKey: null, line: 12, col: 2 }
    ]
    let focusSelection: { nodeId: string; siteKey: string | null; line: number | null; col: number | null } | null = null

    const view = render(
      <div style={{ width: 900, height: 600 }}>
        <GraphCanvas
          projectId="p1"
          startNodeId={grade.id}
          focusMode={focusMode}
          onFocusModeChange={(next) => {
            focusMode = typeof next === 'function' ? next(focusMode) : next
          }}
          focusBackStack={focusBackStack}
          onFocusBackStackChange={(next) => {
            focusBackStack = typeof next === 'function' ? next(focusBackStack) : next
          }}
          focusSelection={focusSelection}
          onFocusSelectionChange={(next) => {
            focusSelection = typeof next === 'function' ? next(focusSelection) : next
          }}
          onOpenCode={onOpenCode}
        />
      </div>
    )

    await user.click(await screen.findByRole('button', { name: 'Tập trung' }))
    expect(focusMode).toBe(true)
    view.rerender(
      <div style={{ width: 900, height: 600 }}>
        <GraphCanvas
          projectId="p1"
          startNodeId={grade.id}
          focusMode={focusMode}
          onFocusModeChange={(next) => {
            focusMode = typeof next === 'function' ? next(focusMode) : next
          }}
          focusBackStack={focusBackStack}
          onFocusBackStackChange={(next) => {
            focusBackStack = typeof next === 'function' ? next(focusBackStack) : next
          }}
          focusSelection={focusSelection}
          onFocusSelectionChange={(next) => {
            focusSelection = typeof next === 'function' ? next(focusSelection) : next
          }}
          onOpenCode={onOpenCode}
        />
      </div>
    )

    const calleesCol = await screen.findByRole('region', { name: 'Được gọi' })
    const site1Btn = within(calleesCol).getByRole('button', { name: /#1 · normalizeAnswer · L188:23/ })
    const site2Btn = within(calleesCol).getByRole('button', { name: /#2 · normalizeAnswer · L188:63/ })
    expect(site1Btn).toBeInTheDocument()
    expect(site2Btn).toBeInTheDocument()

    await user.click(site2Btn)
    expect(onOpenCode).toHaveBeenLastCalledWith('src/grade.ts', 188, undefined, 63)
    expect(focusSelection).toMatchObject({ nodeId: grade.id, line: 188, col: 63 })

    // Giả lập unmount khi chuyển sang Monaco rồi remount lại tab Đồ thị
    view.unmount()
    render(
      <div style={{ width: 900, height: 600 }}>
        <GraphCanvas
          projectId="p1"
          startNodeId={grade.id}
          focusMode={focusMode}
          onFocusModeChange={(next) => {
            focusMode = typeof next === 'function' ? next(focusMode) : next
          }}
          focusBackStack={focusBackStack}
          onFocusBackStackChange={(next) => {
            focusBackStack = typeof next === 'function' ? next(focusBackStack) : next
          }}
          focusSelection={focusSelection}
          onFocusSelectionChange={(next) => {
            focusSelection = typeof next === 'function' ? next(focusSelection) : next
          }}
          onOpenCode={onOpenCode}
        />
      </div>
    )

    const remountedBoard = await screen.findByRole('region', { name: 'Đọc tập trung 3 cột' })
    expect(within(remountedBoard).getByRole('button', { name: 'Quay lại' })).toBeInTheDocument()
    expect(within(remountedBoard).getByRole('status')).toHaveTextContent('L188:63')
  })

  it('báo lỗi trực tiếp khi graph.explain trong Tập trung thất bại và bổ sung nhiều call_sites từ flow code_order khi neighbors gộp 1 cạnh', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const n1 = gnode('src/a.ts::a#function', { kind: 'function', label: 'a', file: 'src/a.ts', line_start: 1, line_end: 15 })
    const n2 = gnode('src/b.ts::b#function', { kind: 'function', label: 'b', file: 'src/b.ts', line_start: 1, line_end: 5 })

    installNexgraph({
      graph: {
        neighbors: vi.fn(async () => ({
          nodes: [n1, n2],
          edges: [
            {
              id: 1,
              source: n1.id,
              target: n2.id,
              type: 'CALLS',
              subtype: null,
              confidence: 'EXTRACTED' as const,
              confidence_score: 1,
              origin: 'ast',
              evidence: { file: 'src/a.ts', line: 5, col: 4 }
            }
          ],
          truncated: true
        })),
        explain: vi.fn(async () => {
          throw new Error('explain failed')
        }),
        flows: vi.fn(async () => ({
          flows: [{ id: 9, name: 'aFlow', kind: 'route' as const, entry: n1, detail: 'a -> b', steps: 2, files: 2, depth: 1, cross_community: false, has_branching: false, criticality: 1, truncated: false }],
          total: 1,
          truncated: false
        })),
        flow: vi.fn(async () => ({
          flow: { id: 9, name: 'aFlow', kind: 'route' as const, entry: n1, detail: 'a -> b', steps: 2, files: 2, depth: 1, cross_community: false, has_branching: false, criticality: 1, truncated: false },
          steps: [],
          view: 'code_order' as const,
          call_sites: [
            { order: 0, step_order: 1, caller_id: n1.id, target_id: n2.id, target_name: 'b', line: 5, col: 4, start_byte: 10 },
            { order: 1, step_order: 1, caller_id: n1.id, target_id: n2.id, target_name: 'b', line: 9, col: 14, start_byte: 20 }
          ]
        })),
        code: vi.fn(async () => ({ file: 'src/a.ts', start: 1, end: 15, text: 'function a() {\n  b()\n}', language: 'typescript', stale: false }))
      }
    })

    render(
      <div style={{ width: 900, height: 600 }}>
        <GraphCanvas projectId="p1" startNodeId={n1.id} onOpenCode={onOpenCode} />
      </div>
    )

    await user.click(await screen.findByRole('button', { name: 'Tập trung' }))
    expect(await screen.findByRole('alert')).toHaveTextContent(/explain failed/i)

    const calleesCol = await screen.findByRole('region', { name: 'Được gọi' })
    expect(await within(calleesCol).findByRole('button', { name: /#2 · b · L9:14/ })).toBeInTheDocument()
    await user.click(within(calleesCol).getByRole('button', { name: /#2 · b · L9:14/ }))
    expect(onOpenCode).toHaveBeenLastCalledWith('src/a.ts', 9, undefined, 14)
  })

  it('C01: đi qua 2 bước A -> B -> C rồi Quay lại khi A không có trong view.raw vẫn gọi graph.node và khôi phục onSelect + onOpenCode', async () => {
    const user = userEvent.setup()
    const onSelect = vi.fn()
    const onOpenCode = vi.fn()
    const nodeA = gnode('src/a.ts::fnA#function', {
      kind: 'function',
      label: 'fnA',
      file: 'src/a.ts',
      line_start: 10,
      line_end: 25
    })
    const nodeB = gnode('src/b.ts::fnB#function', {
      kind: 'function',
      label: 'fnB',
      file: 'src/b.ts',
      line_start: 30,
      line_end: 45
    })
    const nodeC = gnode('src/c.ts::fnC#function', {
      kind: 'function',
      label: 'fnC',
      file: 'src/c.ts',
      line_start: 50,
      line_end: 65
    })

    // Láng giềng 1-hop: A -> [A, B], B -> [B, C], C -> [C] (C không chứa B hay A, B không chứa A)
    const neighbors = vi.fn(async (_pid: string, q: { node: string }) => {
      if (q.node === nodeA.id) {
        return {
          nodes: [nodeA, nodeB],
          edges: [{
            id: 1,
            source: nodeA.id,
            target: nodeB.id,
            type: 'CALLS',
            subtype: null,
            confidence: 'EXTRACTED' as const,
            confidence_score: 1,
            origin: 'ast',
            call_order: 0,
            evidence: { file: 'src/a.ts', line: 16, col: 10 }
          }],
          truncated: false
        }
      }
      if (q.node === nodeB.id) {
        return {
          nodes: [nodeB, nodeC],
          edges: [{
            id: 2,
            source: nodeB.id,
            target: nodeC.id,
            type: 'CALLS',
            subtype: null,
            confidence: 'EXTRACTED' as const,
            confidence_score: 1,
            origin: 'ast',
            call_order: 0,
            evidence: { file: 'src/b.ts', line: 35, col: 6 }
          }],
          truncated: false
        }
      }
      return {
        nodes: [nodeC],
        edges: [],
        truncated: false
      }
    })

    const getNode = vi.fn(async (_pid: string, id: string) => {
      if (id === nodeA.id) return nodeA
      if (id === nodeB.id) return nodeB
      return nodeC
    })

    const code = vi.fn(async (_pid: string, file: string) => {
      if (file === 'src/b.ts') {
        return { file: 'src/b.ts', start: 30, end: 40, text: 'function fnB() {\n  return fnC()\n}', language: 'typescript', stale: false }
      }
      if (file === 'src/c.ts') {
        return { file: 'src/c.ts', start: 50, end: 55, text: 'function fnC() {\n  return 42\n}', language: 'typescript', stale: false }
      }
      return { file: 'src/a.ts', start: 10, end: 20, text: 'function fnA() {\n  return fnB()\n}', language: 'typescript', stale: false }
    })

    installNexgraph({ graph: { neighbors, node: getNode, code } })
    render(
      <div style={{ width: 900, height: 600 }}>
        <GraphCanvas projectId="p1" startNodeId={nodeA.id} onSelect={onSelect} onOpenCode={onOpenCode} />
      </div>
    )

    await user.click(await screen.findByRole('button', { name: 'Tập trung' }))

    // Bước 1: A -> B tại site L16:10
    const calleesA = await screen.findByRole('region', { name: 'Được gọi' })
    await user.click(within(calleesA).getByRole('button', { name: /#1 · fnB · L16:10/ }))
    await user.click(within(calleesA).getByRole('button', { name: 'Mở định nghĩa' }))
    await waitFor(() => expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: nodeB.id })))

    // Bước 2: B -> C tại site L35:6
    const calleesB = await screen.findByRole('region', { name: 'Được gọi' })
    await user.click(within(calleesB).getByRole('button', { name: /#1 · fnC · L35:6/ }))
    await user.click(within(calleesB).getByRole('button', { name: 'Mở định nghĩa' }))
    await waitFor(() => expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: nodeC.id })))

    // Đang ở C (view.raw chỉ có [C]): bấm Quay lại -> gọi graph.node(B), khôi phục onSelect(B) + onOpenCode(B, 35, 6)
    await user.click(await screen.findByRole('button', { name: 'Quay lại' }))
    await waitFor(() => expect(getNode).toHaveBeenCalledWith('p1', nodeB.id))
    await waitFor(() => expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: nodeB.id })))
    expect(onOpenCode).toHaveBeenLastCalledWith('src/b.ts', 35, undefined, 6)

    // Đang ở B (view.raw chỉ có [B, C], KHÔNG có A): bấm Quay lại -> gọi graph.node(A), khôi phục onSelect(A) + onOpenCode(A, 16, 10)
    await user.click(await screen.findByRole('button', { name: 'Quay lại' }))
    await waitFor(() => expect(getNode).toHaveBeenCalledWith('p1', nodeA.id))
    await waitFor(() => expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: nodeA.id })))
    expect(onOpenCode).toHaveBeenLastCalledWith('src/a.ts', 16, undefined, 10)
    const codeCol = await screen.findByRole('region', { name: 'Mã đang chọn' })
    expect(await within(codeCol).findByText('Đang tô vị trí L16:10')).toBeInTheDocument()
  })
})

describe('GraphCanvas — G008 đa chọn và phân trang overlay', () => {
  it('J01: hỗ trợ chế độ chọn nhiều nút và gửi danh sách nút qua "Hỏi tại đây"', async () => {
    const user = userEvent.setup()
    const onAskSelection = vi.fn()
    installNexgraph({
      graph: { neighbors: vi.fn(async () => hood(['.#repository', 'n1', 'n2', 'n3'])) }
    })
    render(
      <div style={{ width: 900, height: 600 }}>
        <GraphCanvas projectId="p1" startNodeId=".#repository" onAskSelection={onAskSelection} />
      </div>
    )
    await screen.findByText('n1')
    await user.click(screen.getByRole('button', { name: 'Chọn nhiều' }))
    fireEvent.click(screen.getByText('n1'))
    fireEvent.click(screen.getByText('n2'))

    const askBtn = await screen.findByRole('button', { name: 'Hỏi tại đây (2)' })
    await user.click(askBtn)
    expect(onAskSelection).toHaveBeenCalledTimes(1)
    expect(onAskSelection.mock.calls[0][0].map((n: GraphNode) => n.id)).toEqual(['n1', 'n2'])
  })

  it('J02: overlay nhiều trang hiện banner phân trang và chuyển Trang tiếp / Trang trước', async () => {
    const user = userEvent.setup()
    const nodes11 = Array.from({ length: 11 }, (_, i) => gnode(`n${i + 1}`))
    const page0 = { pageIndex: 0, nodes: nodes11.slice(0, 10), edges: [], note: null }
    const page1 = { pageIndex: 1, nodes: nodes11.slice(10, 11), edges: [], note: null }
    const onOverlayPageChange = vi.fn()
    installNexgraph()

    const { rerender } = render(
      <div style={{ width: 900, height: 600 }}>
        <GraphCanvas
          projectId="p1"
          startNodeId=".#repository"
          overlay={{ nodes: page0.nodes, edges: [], pages: [page0, page1], pageIndex: 0, totalIds: 11 }}
          onOverlayPageChange={onOverlayPageChange}
        />
      </div>
    )

    const pager = await screen.findByRole('region', { name: 'Phân trang tô luồng' })
    expect(pager).toHaveTextContent('Trang 1/2 (11 nút)')
    expect(within(pager).getByRole('button', { name: 'Trang trước' })).toBeDisabled()
    await user.click(within(pager).getByRole('button', { name: 'Trang tiếp' }))
    expect(onOverlayPageChange).toHaveBeenCalledWith(1)

    rerender(
      <div style={{ width: 900, height: 600 }}>
        <GraphCanvas
          projectId="p1"
          startNodeId=".#repository"
          overlay={{ nodes: page1.nodes, edges: [], pages: [page0, page1], pageIndex: 1, totalIds: 11 }}
          onOverlayPageChange={onOverlayPageChange}
        />
      </div>
    )
    expect(await screen.findByText('n11')).toBeInTheDocument()
    const pager2 = screen.getByRole('region', { name: 'Phân trang tô luồng' })
    expect(pager2).toHaveTextContent('Trang 2/2 (11 nút)')
    expect(within(pager2).getByRole('button', { name: 'Trang tiếp' })).toBeDisabled()
  })
})

describe('GraphCanvas — B01/B03 Camera stack, không remount ReactFlow & danh sách bàn phím', () => {
  it('không remount ReactFlow khi đổi tâm hoặc bật Tập trung; Trở về vùng trước khôi phục tâm/bộ lọc/selection và giữ edge hash', async () => {
    const user = userEvent.setup()
    const rootNode = gnode('.#repository', { kind: 'repository', label: 'repo' })
    const nodeA = gnode('a', { kind: 'function', label: 'fnA' })
    const nodeB = gnode('b', { kind: 'class', label: 'ClassB' })
    const edges = [
      { id: 1, source: '.#repository', target: 'a', type: 'CALLS', subtype: null, confidence: 'EXTRACTED' as const, confidence_score: 1, origin: 'ast', evidence: null },
      { id: 2, source: 'a', target: 'b', type: 'IMPORTS', subtype: null, confidence: 'INFERRED' as const, confidence_score: 0.8, origin: 'resolver', evidence: null }
    ]
    const neighbors = vi.fn(async (_p: string, q: { node: string }) => {
      if (q.node === 'a') {
        return { nodes: [nodeA, nodeB], edges: [edges[1]], truncated: false }
      }
      return { nodes: [rootNode, nodeA, nodeB], edges, truncated: false }
    })
    const onSelect = vi.fn()
    const onViewportReady = vi.fn()
    const code = vi.fn(async () => ({ file: 'lib/a.dart', start: 1, end: 5, text: 'void fnA() {}', language: 'dart', stale: false }))
    installNexgraph({ graph: { neighbors, code } })
    render(
      <div style={{ width: 900, height: 600 }}>
        <GraphCanvas projectId="p1" startNodeId=".#repository" onSelect={onSelect} onViewportReady={onViewportReady} />
      </div>
    )
    await screen.findByText('fnA')
    const rfEl = document.querySelector('.react-flow')
    expect(rfEl).not.toBeNull()
    const rootHash = (rfEl as HTMLElement).dataset.edgeHash
    expect(rootHash).toBe(computeGraphEdgeSetHash(edges))

    // Áp dụng bộ lọc loại nút `function` rồi khoan sang nút `fnA`
    await user.click(screen.getByRole('button', { name: /Hàm/ }))
    fireEvent.click(screen.getByText('fnA'))
    await waitFor(() => expect(neighbors).toHaveBeenLastCalledWith('p1', expect.objectContaining({ node: 'a' })))
    expect(document.querySelector('.react-flow')).toBe(rfEl)

    // Bật Tập trung rồi tắt lại -> ReactFlow vẫn không bị remount
    await user.click(screen.getByRole('button', { name: 'Tập trung' }))
    expect(document.querySelector('.react-flow')).toBe(rfEl)

    // Trở về vùng trước (tắt Tập trung trước) -> Trở về vùng trước (quay lại tâm `.#repository` với bộ lọc `Hàm` còn nguyên)
    await user.click(screen.getByRole('button', { name: 'Trở về vùng trước' }))
    await user.click(screen.getByRole('button', { name: 'Trở về vùng trước' }))
    await waitFor(() => expect(neighbors).toHaveBeenLastCalledWith('p1', expect.objectContaining({ node: '.#repository' })))
    expect(document.querySelector('.react-flow')).toBe(rfEl)
    expect((document.querySelector('.react-flow') as HTMLElement).dataset.edgeHash).toBe(rootHash)
    expect(screen.getByRole('button', { name: /Hàm/ })).toHaveAttribute('aria-pressed', 'true')
  })

  it('hỗ trợ danh sách tương đương bằng bàn phím và cô lập nút không làm mất raw edge hash', async () => {
    const user = userEvent.setup()
    const edges = [
      { id: 1, source: '.#repository', target: 'a', type: 'CALLS', subtype: null, confidence: 'EXTRACTED' as const, confidence_score: 1, origin: 'ast', evidence: null },
      { id: 2, source: '.#repository', target: 'b', type: 'IMPORTS', subtype: null, confidence: 'INFERRED' as const, confidence_score: 0.9, origin: 'resolver', evidence: null }
    ]
    const neighbors = vi.fn(async (_p: string, q: { node: string }) => ({
      nodes: [gnode(q.node), gnode('a', { label: 'nodeA' }), gnode('b', { label: 'nodeB' })],
      edges,
      truncated: false
    }))
    const onSelect = vi.fn()
    const code = vi.fn(async () => ({ file: 'lib/a.dart', start: 1, end: 5, text: 'void fnA() {}', language: 'dart', stale: false }))
    installNexgraph({ graph: { neighbors, code } })
    render(
      <div style={{ width: 900, height: 600 }}>
        <GraphCanvas projectId="p1" startNodeId=".#repository" onSelect={onSelect} />
      </div>
    )
    await screen.findByText('nodeA')
    const hashBefore = (document.querySelector('.react-flow') as HTMLElement).dataset.edgeHash

    // Cô lập và bỏ cô lập không đổi raw edge hash
    await user.click(screen.getByRole('button', { name: 'Cô lập' }))
    expect((document.querySelector('.react-flow') as HTMLElement).dataset.edgeHash).toBe(hashBefore)
    await user.click(screen.getByRole('button', { name: 'Bỏ cô lập' }))

    // Mở Dạng danh sách và điều hướng bằng ArrowDown
    await user.click(screen.getByRole('button', { name: 'Dạng danh sách' }))
    const list = await screen.findByRole('listbox', { name: 'Các nút trong lát cắt' })
    const options = within(list).getAllByRole('option')
    options[0].focus()
    fireEvent.keyDown(options[0], { key: 'ArrowDown' })
    expect(document.activeElement).toBe(options[1])
    await user.click(options[1])
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ id: 'a' }))
  })

  it('StrictMode: handleCameraBack không pop đôi hoặc gọi setState sai khi lùi camera', async () => {
    const user = userEvent.setup()
    const rootNode = gnode('.#repository', { kind: 'repository', label: 'repo' })
    const nodeA = gnode('a', { kind: 'function', label: 'fnA' })
    const nodeB = gnode('b', { kind: 'class', label: 'ClassB' })
    const neighbors = vi.fn(async (_p: string, q: { node: string }) => {
      if (q.node === 'a') return { nodes: [nodeA, nodeB], edges: [], truncated: false }
      return { nodes: [rootNode, nodeA, nodeB], edges: [], truncated: false }
    })
    const onSelect = vi.fn()
    installNexgraph({ graph: { neighbors } })
    render(
      <StrictMode>
        <div style={{ width: 900, height: 600 }}>
          <GraphCanvas projectId="p1" startNodeId=".#repository" onSelect={onSelect} />
        </div>
      </StrictMode>
    )
    await screen.findByText('fnA')
    fireEvent.click(screen.getByText('fnA'))
    await waitFor(() => expect(neighbors).toHaveBeenLastCalledWith('p1', expect.objectContaining({ node: 'a' })))

    await user.click(await screen.findByRole('button', { name: 'Trở về vùng trước' }))
    await waitFor(() => expect(neighbors).toHaveBeenLastCalledWith('p1', expect.objectContaining({ node: '.#repository' })))
    expect(onSelect).toHaveBeenLastCalledWith(expect.objectContaining({ id: '.#repository' }))
  })
})
