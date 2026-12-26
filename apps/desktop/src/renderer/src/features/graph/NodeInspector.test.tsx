// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { EdgeEvidenceDetail, GraphNode, NodeExplain } from '@nexgraph/contracts/graph-types'
import { installNexgraph } from '../../test-utils'
import { NodeInspector } from './NodeInspector'

const gnode = (id: string, label: string, over: Partial<GraphNode> = {}): GraphNode => ({ id, kind: 'function', label, qualified_name: label,
  language: 'python', file: 't.py', line_start: 1, line_end: 2, is_test: false, origin: 'ast', signature: null, community: null, ...over })

const target = gnode('t.py::target#function', 'target')
const explain = (over: Partial<NodeExplain> = {}): NodeExplain => ({
  node: target, degree: 26, community: { id: 'com:3', label: 'Thanh toán' },
  groups: [
    { direction: 'in', type: 'CALLS', total: 25, nodes: [gnode('a.py::a0#function', 'a0')],
      more_by_file: [{ file: 'c.py', count: 3 }, { file: 'd.py', count: 2 }] },
    { direction: 'out', type: 'CALLS', total: 1, nodes: [gnode('t.py::helper#function', 'helper')], more_by_file: [] }
  ], ...over
})

describe('NodeInspector', () => {
  it('thẻ Giải thích hiện bậc, cụm, nhóm cạnh và phần bị gom theo tệp', async () => {
    const { api } = installNexgraph({ graph: { explain: vi.fn(async () => explain()) } })
    const onOpenNode = vi.fn()
    render(<NodeInspector node={target} projectId="p1" onOpenNode={onOpenNode} />)
    expect(await screen.findByText('26 liên kết · cụm Thanh toán')).toBeInTheDocument()
    expect(api.graph.explain).toHaveBeenCalledWith('p1', 't.py::target#function')
    expect(screen.getByText('← CALLS (25)')).toBeInTheDocument()
    expect(screen.getByText('+5 trong 2 tệp: c.py (3), d.py (2)')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'helper' }))
    expect(onOpenNode).toHaveBeenCalledWith(expect.objectContaining({ id: 't.py::helper#function' }))
  })

  it('node document có nút Đọc mục, bấm thì hiện thân mục', async () => {
    const doc = gnode('docs/guide.md::Setup#document', 'Setup', { kind: 'document', file: 'docs/guide.md', language: 'markdown' })
    const section = vi.fn(async () => ({ node: doc, file: 'docs/guide.md', start: 5, end: 9, text: '## Setup\nchạy [REDACTED]', truncated: false, stale: false }))
    installNexgraph({ graph: { explain: vi.fn(async () => explain({ node: doc, groups: [], degree: 0, community: null })), section } })
    render(<NodeInspector node={doc} projectId="p1" />)
    await userEvent.click(screen.getByRole('button', { name: 'Đọc mục' }))
    expect(section).toHaveBeenCalledWith('p1', 'docs/guide.md::Setup#document')
    expect(await screen.findByText(/chạy \[REDACTED\]/)).toBeInTheDocument()
  })

  it('mục bị cắt hiện dòng nhỏ "Đã cắt bớt — mở tệp để xem đầy đủ" kèm file:dòng (UI-TRUNC, M2)', async () => {
    const doc = gnode('docs/guide.md::Setup#document', 'Setup', { kind: 'document', file: 'docs/guide.md', language: 'markdown' })
    const section = vi.fn(async () => ({ node: doc, file: 'docs/guide.md', start: 5, end: 9, text: '## Setup', truncated: true, stale: false }))
    installNexgraph({ graph: { explain: vi.fn(async () => explain({ node: doc, groups: [], degree: 0, community: null })), section } })
    render(<NodeInspector node={doc} projectId="p1" />)
    await userEvent.click(screen.getByRole('button', { name: 'Đọc mục' }))
    expect(await screen.findByRole('status')).toHaveTextContent('Đã cắt bớt — mở tệp để xem đầy đủ')
    // M2 (review #51): giữ chi tiết mở đúng tệp:dòng nào, không chỉ câu chung.
    expect(screen.getByRole('status')).toHaveTextContent('docs/guide.md:5–9')
  })

  it('node không phải document không có nút Đọc mục', () => {
    installNexgraph({ graph: { explain: vi.fn(async () => explain()) } })
    render(<NodeInspector node={target} projectId="p1" />)
    expect(screen.queryByRole('button', { name: 'Đọc mục' })).not.toBeInTheDocument()
  })

  it('node nguồn ảo (nguon://) không có nút Mở mã — không mở tab chết (MIN-54)', () => {
    const pkg = gnode('nguon://cargo:1::app#package', 'app', { kind: 'package', file: 'nguon://cargo:1', language: 'rust' })
    render(<NodeInspector node={pkg} onOpenCode={vi.fn()} />)
    expect(screen.getByRole('heading', { name: 'app' })).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Mở mã' })).not.toBeInTheDocument()
  })

  it('CH-10: nút Xem tất cả gọi explain với limit=200 và Thu gọn quay về mặc định', async () => {
    const explainFn = vi.fn()
      .mockResolvedValueOnce(explain())
      .mockResolvedValueOnce(explain({
        groups: [
          { direction: 'in', type: 'CALLS', total: 25, nodes: [gnode('a.py::a0#function', 'a0'), gnode('c.py::c0#function', 'c0')], more_by_file: [] },
          { direction: 'out', type: 'CALLS', total: 1, nodes: [gnode('t.py::helper#function', 'helper')], more_by_file: [] }
        ]
      }))
      .mockResolvedValueOnce(explain())
    installNexgraph({ graph: { explain: explainFn } })
    render(<NodeInspector node={target} projectId="p1" onOpenNode={vi.fn()} />)
    const expandBtn = await screen.findByRole('button', { name: 'Xem tất cả' })
    await userEvent.click(expandBtn)
    expect(explainFn).toHaveBeenNthCalledWith(2, 'p1', 't.py::target#function', { limit: 200 })
    expect(await screen.findByRole('button', { name: 'c0' })).toBeInTheDocument()
    const collapseBtn = screen.getByRole('button', { name: 'Thu gọn' })
    await userEvent.click(collapseBtn)
    expect(explainFn).toHaveBeenNthCalledWith(3, 'p1', 't.py::target#function')
  })
})

describe('NodeInspector — kết quả AI (W9)', () => {
  it('nút do AI tạo có nhãn suy luận bởi AI', async () => {
    installNexgraph({ graph: { explain: vi.fn(async () => explain()) } })
    render(<NodeInspector node={gnode('README.md::Ý tưởng#concept', 'Ý tưởng', { kind: 'concept', origin: 'llm' })} projectId="p1" onOpenNode={vi.fn()} />)
    expect(await screen.findByText(/Suy luận bởi AI/)).toBeInTheDocument()
  })
})

describe('NodeInspector — C01 hai chiều A ↔ B, phân trang nhóm & C12 Bằng chứng cạnh', () => {
  it('hiển thị nhãn A ↔ B và Đệ quy trong Giải thích và phân trang Xem thêm từng nhóm', async () => {
    const user = userEvent.setup()
    const mutualNode = gnode('b.py::peer#function', 'peer')
    const manyNodes = Array.from({ length: 12 }, (_, idx) => gnode(`m${idx}.py::fn${idx}#function`, `fn${idx}`))
    const biExplain: NodeExplain = {
      node: target,
      degree: 14,
      community: null,
      groups: [
        { direction: 'in', type: 'CALLS', total: 14, nodes: [target, mutualNode, ...manyNodes], more_by_file: [] },
        { direction: 'out', type: 'CALLS', total: 1, nodes: [mutualNode], more_by_file: [] }
      ]
    }
    installNexgraph({ graph: { explain: vi.fn(async () => biExplain) } })
    render(<NodeInspector node={target} projectId="p1" onOpenNode={vi.fn()} />)

    expect(await screen.findByText('← CALLS (14)')).toBeInTheDocument()
    expect(screen.getAllByText('A ↔ B').length).toBeGreaterThanOrEqual(2)
    expect(screen.getByText('Đệ quy')).toBeInTheDocument()

    // Nhóm in có 14 nút, ban đầu hiện 10 nút -> fn10 chưa hiện cho đến khi bấm Xem thêm của nhóm
    expect(screen.queryByRole('button', { name: 'fn10' })).not.toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Xem thêm' }))
    expect(await screen.findByRole('button', { name: 'fn10' })).toBeInTheDocument()
  })

  it('C12: hiển thị chuỗi phân giải của cạnh có dòng bấm được và không bịa dòng cho cạnh suy luận thiếu dòng', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    installNexgraph({ graph: { explain: vi.fn(async () => explain({ groups: [] })) } })

    const { rerender } = render(
      <NodeInspector
        node={target}
        projectId="p1"
        onOpenCode={onOpenCode}
        selectedEdge={{
          id: 99,
          source: target.id,
          target: 't.py::helper#function',
          type: 'CALLS',
          subtype: null,
          confidence: 'EXTRACTED',
          confidence_score: 1,
          origin: 'ast',
          rationale: 'Lời gọi trực tiếp trong thân hàm target',
          resolution_method: 'tree_sitter_ast',
          evidence: { file: 'src/t.py', source_file: 'src/t.py', line: 14, col: 6 }
        }}
      />
    )

    const drawer = await screen.findByRole('region', { name: 'Bằng chứng cạnh' })
    expect(drawer).toHaveTextContent('tree_sitter_ast')
    expect(drawer).toHaveTextContent('Dòng 14, cột 6')
    expect(drawer).toHaveTextContent('Lời gọi trực tiếp trong thân hàm target')
    await user.click(screen.getByRole('button', { name: 'src/t.py:14:6' }))
    expect(onOpenCode).toHaveBeenCalledWith('src/t.py', 14, undefined, 6)

    // Cạnh suy luận không có line -> tuyệt đối không bịa dòng 1 hay link giả
    rerender(
      <NodeInspector
        node={target}
        projectId="p1"
        onOpenCode={onOpenCode}
        selectedEdge={{
          id: 100,
          source: target.id,
          target: 'ext.py::remote#function',
          type: 'INFERRED_CALL',
          subtype: null,
          confidence: 'INFERRED',
          confidence_score: 0.72,
          origin: 'llm',
          resolution_method: 'semantic_inference',
          missing_reason: 'Không có vị trí AST tĩnh cho lời gọi suy luận.',
          evidence: null
        }}
      />
    )

    const inferredDrawer = await screen.findByRole('region', { name: 'Bằng chứng cạnh' })
    expect(inferredDrawer).toHaveTextContent('semantic_inference')
    expect(inferredDrawer).toHaveTextContent('Chưa có dòng bằng chứng')
    expect(inferredDrawer).toHaveTextContent('Không có vị trí AST tĩnh cho lời gọi suy luận.')
    expect(inferredDrawer.querySelector('button.link')).toBeNull()
  })

  it('M1.3c: tải live edgeEvidence với bộ chặn phản hồi cũ (stale-request guard) và fallback siêu dữ liệu tĩnh khi lỗi', async () => {
    let resolveSlow!: (v: EdgeEvidenceDetail) => void
    const edgeEvidence = vi.fn((_pid: string, opts: { sourceId: string; targetId: string; line?: number }): Promise<EdgeEvidenceDetail> => {
      if (opts.targetId === 't.py::slow#function') {
        return new Promise<EdgeEvidenceDetail>((resolve) => { resolveSlow = resolve })
      }
      if (opts.targetId === 't.py::broken#function') {
        return Promise.reject(new Error('network down'))
      }
      return Promise.resolve({
        source_id: opts.sourceId,
        target_id: opts.targetId,
        edge_count: 2,
        source_file: 'src/live.ts',
        line: 22,
        col: 9,
        resolution_method: 'resolver.exact',
        confidence: 'EXTRACTED' as const,
        confidence_score: 1,
        rationale: 'Live resolution rationale',
        missing_reason: null,
        resolution_chain: [
          { edge_id: 1, edge_type: 'CALLS', source_file: 'src/live.ts', line: 22, col: 9, resolution_method: 'resolver.exact' },
          { edge_id: 2, edge_type: 'CALLS', source_file: 'src/live.ts', line: 35, col: 4, resolution_method: 'resolver.exact' }
        ]
      })
    })
    installNexgraph({ graph: { explain: vi.fn(async () => explain({ groups: [] })), edgeEvidence } })

    const onOpenCode = vi.fn()
    const { rerender } = render(
      <NodeInspector
        node={target}
        projectId="p1"
        onOpenCode={onOpenCode}
        selectedEdge={{
          id: 1,
          source: target.id,
          target: 't.py::slow#function',
          type: 'CALLS',
          subtype: null,
          confidence: 'INFERRED',
          confidence_score: 0.7,
          origin: 'resolver',
          resolution_method: 'static_fallback_slow',
          evidence: { file: 'src/static.ts', line: 5, col: 1 }
        }}
      />
    )

    // Chuyển nhanh sang cạnh fast trước khi cạnh slow kịp trả về
    rerender(
      <NodeInspector
        node={target}
        projectId="p1"
        onOpenCode={onOpenCode}
        selectedEdge={{
          id: 2,
          source: target.id,
          target: 't.py::fast#function',
          type: 'CALLS',
          subtype: null,
          confidence: 'INFERRED',
          confidence_score: 0.7,
          origin: 'resolver',
          evidence: { file: 'src/static.ts', line: 8, col: 2 }
        }}
      />
    )

    const drawer = await screen.findByRole('region', { name: 'Bằng chứng cạnh' })
    expect(await screen.findByText('Live resolution rationale')).toBeInTheDocument()
    expect(drawer).toHaveTextContent('src/live.ts:22:9')
    expect(drawer).toHaveTextContent('Chuỗi phân giải (2)')

    // Phản hồi chậm của cạnh slow trả về sau -> bị bỏ qua, không ghi đè cạnh fast
    resolveSlow({
      source_id: target.id,
      target_id: 't.py::slow#function',
      edge_count: 1,
      source_file: 'src/stale.ts',
      line: 99,
      col: 1,
      resolution_method: 'stale_method',
      confidence: 'EXTRACTED',
      confidence_score: 1,
      rationale: 'STALE_RESPONSE',
      missing_reason: null,
      resolution_chain: []
    })
    await screen.findByText('Live resolution rationale')
    expect(screen.queryByText('STALE_RESPONSE')).not.toBeInTheDocument()

    // Cạnh lỗi API -> fallback sạch về siêu dữ liệu tĩnh
    rerender(
      <NodeInspector
        node={target}
        projectId="p1"
        onOpenCode={onOpenCode}
        selectedEdge={{
          id: 3,
          source: target.id,
          target: 't.py::broken#function',
          type: 'CALLS',
          subtype: null,
          confidence: 'EXTRACTED',
          confidence_score: 1,
          origin: 'ast',
          resolution_method: 'static_ast_method',
          rationale: 'Static fallback rationale',
          evidence: { file: 'src/fallback.ts', line: 17, col: 3 }
        }}
      />
    )
    expect(await screen.findByText('Static fallback rationale')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'src/fallback.ts:17:3' })).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent(/network down/i)

    // edge_count === 0 vẫn giữ missing_reason trả về từ engine
    edgeEvidence.mockResolvedValueOnce({
      source_id: target.id,
      target_id: 't.py::zero#function',
      edge_count: 0,
      missing_reason: 'Không có dòng AST trong bảng cạnh cho liên kết tổng hợp.',
      resolution_chain: []
    })
    rerender(
      <NodeInspector
        node={target}
        projectId="p1"
        onOpenCode={onOpenCode}
        selectedEdge={{
          id: 4,
          source: target.id,
          target: 't.py::zero#function',
          type: 'CALLS',
          subtype: null,
          confidence: null,
          confidence_score: null,
          origin: null,
          evidence: null
        }}
      />
    )
    expect(await screen.findByText('Không có dòng AST trong bảng cạnh cho liên kết tổng hợp.')).toBeInTheDocument()
  })
})

describe('NodeInspector — C05 Hồ sơ phân giải theo ngữ cảnh & khoá nhảy dòng khi thiếu vị trí thực', () => {
  it('hiển thị exports, callers, mục đích tất định, tác động dữ liệu, tác giả VCS và tên trùng', async () => {
    const onOpenNode = vi.fn()
    const onOpenCode = vi.fn()
    const loadA = gnode('a.py::load#function', 'load', { file: 'a.py', line_start: 4, line_end: 10 })
    const loadB = gnode('b.py::load#function', 'load', { file: 'b.py', line_start: 4, line_end: 8 })
    installNexgraph({ graph: { explain: vi.fn(async () => explain({ node: loadA, groups: [] })) } })

    render(
      <NodeInspector
        node={loadA}
        projectId="p1"
        onOpenNode={onOpenNode}
        onOpenCode={onOpenCode}
        profile={{
          resolved: true,
          node: loadA,
          has_real_location: true,
          summary_only: false,
          intent: 'Tải cấu hình dịch vụ và đồng bộ bảng sessions.',
          depth: 2,
          reachable_from_entries: [
            { flow_id: 1, flow_name: 'login', entry_kind: 'route', entry_id: 'r1', entry_label: 'POST /login', depth: 2, reason: 'Đi từ POST /login qua 2 bước' }
          ],
          exports: [{ id: 'a.py::load#function', label: 'load', kind: 'function' }],
          callers: [{ node: gnode('c.py::init#function', 'init', { file: 'c.py' }), line: 12 }],
          data_touches: [{ id: 'db::sessions#table', label: 'sessions', kind: 'table' }],
          authors: [{ author: 'Tinh Dev', commits: 4, last_timestamp: 1735000000, source: 'git' }],
          vcs_source: 'git',
          duplicates: [loadB]
        }}
      />
    )

    expect(screen.getByText('Tải cấu hình dịch vụ và đồng bộ bảng sessions.')).toBeInTheDocument()
    expect(screen.getByText('Độ sâu từ điểm vào: 2')).toBeInTheDocument()
    expect(screen.getByText('Đi từ POST /login qua 2 bước')).toBeInTheDocument()
    expect(screen.getByText(/Tinh Dev/)).toBeInTheDocument()
    expect(screen.getByText(/sessions \(table\)/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'b.py:4' })).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Mở mã' })).toBeEnabled()
  })

  it('bắt chọn ngữ cảnh khi trùng tên và khoá nút Mở mã khi node chỉ có tóm tắt không có line_start', async () => {
    const user = userEvent.setup()
    const onSelectCandidate = vi.fn()
    const loadA = gnode('a.py::load#function', 'load', { file: 'a.py', line_start: 4, line_end: 8 })
    const loadB = gnode('b.py::load#function', 'load', { file: 'b.py', line_start: 4, line_end: 8 })

    const { rerender } = render(
      <NodeInspector node={null} candidates={[loadA, loadB]} onSelectCandidate={onSelectCandidate} />
    )
    expect(screen.getByText('Chọn ngữ cảnh cho load')).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: /b\.py/ }))
    expect(onSelectCandidate).toHaveBeenCalledWith(loadB)

    const summaryOnly = gnode('docs.py::Summary#concept', 'Summary', {
      kind: 'concept', file: 'docs.py', line_start: null, line_end: null
    })
    installNexgraph({ graph: { explain: vi.fn(async () => explain({ node: summaryOnly, groups: [] })) } })
    rerender(<NodeInspector node={summaryOnly} projectId="p1" onOpenCode={vi.fn()} />)
    expect(screen.getByText('Chỉ có tóm tắt — không có vị trí dòng thực.')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Mở mã' })).toBeDisabled()
  })

  it('G012: hiển thị thông báo lỗi nhẹ khi graph.symbolProfile reject, nhưng im lặng nếu hàm không tồn tại', async () => {
    installNexgraph({
      graph: {
        explain: vi.fn(async () => explain({ groups: [] })),
        symbolProfile: vi.fn(async () => { throw new Error('Profile endpoint error') })
      }
    })
    const view = render(<NodeInspector node={target} projectId="p1" />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Profile endpoint error')
    view.unmount()

    installNexgraph({
      graph: {
        explain: vi.fn(async () => explain({ groups: [] })),
        symbolProfile: undefined as never
      }
    })
    render(<NodeInspector node={target} projectId="p1" />)
    await screen.findByText('← CALLS (25)').catch(() => {})
    expect(screen.queryByRole('alert')).toBeNull()
  })

  it('NEW-BUG-02: truyền đúng relPath và line của node xuống NodeMemory cho tab Ghi chú dòng', async () => {
    const deepNode = gnode('src/billing.py::charge#function', 'charge', { file: 'src/billing.py', line_start: 42, line_end: 60 })
    const annotationsCreate = vi.fn(async () => ({
      id: 'ann-1',
      project_id: 'p1',
      node_id: deepNode.id,
      rel_path: 'src/billing.py',
      line: 42,
      body: 'Kiểm tra guard',
      shared: false,
      author: 'user' as const,
      rebind_status: 'bound' as const,
      created_at: 1_700_000_000,
      updated_at: 1_700_000_000
    }))
    installNexgraph({
      graph: { explain: vi.fn(async () => explain({ node: deepNode, groups: [] })) },
      memory: {
        recall: vi.fn(async () => ({ memories: [] })),
        annotationsList: vi.fn(async () => []),
        annotationsCreate
      } as never
    })
    const user = userEvent.setup()
    render(<NodeInspector node={deepNode} projectId="p1" />)
    await user.click(await screen.findByRole('tab', { name: /Ghi chú dòng/ }))
    const lineInput = await screen.findByLabelText(/Ghi chú dòng|Nội dung ghi chú|Thêm ghi chú/)
    await user.type(lineInput, 'Kiểm tra guard')
    await user.click(screen.getByRole('button', { name: /Lưu ghi chú|Thêm ghi chú/ }))
    await waitFor(() => expect(annotationsCreate).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({
        rel_path: 'src/billing.py',
        line: 42
      })
    ))
  })
})
