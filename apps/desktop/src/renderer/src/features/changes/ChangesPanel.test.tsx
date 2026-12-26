// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import type { AffectedResult, GraphNode } from '@nexgraph/contracts/graph-types'
import type { DocDriftReport, VerifyChanges } from '@nexgraph/contracts/m4-review'
import { emptyChanges, emptyVerificationReport, installNexgraph } from '../../test-utils'
import { ChangesPanel } from './ChangesPanel'
import { DocDriftPanel } from './DocDriftPanel'

const gnode = (id: string, label: string, over: Partial<GraphNode> = {}): GraphNode => ({
  id, kind: 'method', label, qualified_name: label, language: 'dart', file: 'lib/a.dart', line_start: 3, line_end: 9,
  is_test: false, origin: 'ast', signature: null, community: null, ...over
})

const full = emptyChanges({
  changed_files: [{ path: 'lib/services/auth_service.dart', status: 'M', old_path: null }, { path: 'lib/new.dart', status: 'A', old_path: null }],
  changed_nodes: [gnode('n:login', 'login')],
  impacted: [{ node: gnode('n:build', 'build'), score: 1, hops: 1 }, { node: gnode('n:screen', 'LoginScreen'), score: 0.36, hops: 2 }],
  tests: [gnode('n:t', 'login returns a user', { kind: 'test', is_test: true })],
  test_gaps: [{ ...gnode('n:gap', 'logout'), qualified_name: 'AuthService.logout' }]
})

const base = { loading: false, error: null, onReload: vi.fn(), onOpenNode: vi.fn() }

describe('ChangesPanel', () => {
  it('names the comparison base: short SHA for git, the note without git', () => {
    const { rerender } = render(<ChangesPanel {...base} changes={full} />)
    expect(screen.getByText('So với HEAD a1b2c3d')).toBeInTheDocument()
    rerender(<ChangesPanel {...base} changes={{ ...full, base: 'last_index', base_commit: null, note: 'Không có Git: so với lần lập chỉ mục trước' }} />)
    expect(screen.getByText('Không có Git: so với lần lập chỉ mục trước')).toBeInTheDocument()
  })

  it('lists files with status, impacted nodes with score and hops, tests and gaps', () => {
    render(<ChangesPanel {...base} changes={full} />)
    const files = screen.getByRole('region', { name: 'Đã thay đổi' })
    expect(within(files).getByText('lib/services/auth_service.dart')).toBeInTheDocument()
    expect(within(files).getByText('M')).toBeInTheDocument()
    expect(within(files).getByText('A')).toBeInTheDocument()
    const impacted = screen.getByRole('region', { name: 'Vùng ảnh hưởng' })
    expect(within(impacted).getByText('1,00')).toBeInTheDocument()
    expect(within(impacted).getByText('0,36')).toBeInTheDocument()
    expect(within(impacted).getByText('2 bước')).toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: 'Test liên quan' })).getByText('login returns a user')).toBeInTheDocument()
    const gaps = screen.getByRole('region', { name: 'Chưa có test' })
    expect(within(gaps).getByText('AuthService.logout')).toBeInTheDocument() // tên lớp phân biệt hai phương thức cùng nhãn
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
  })

  it('opens a node when its entry is clicked', async () => {
    const onOpenNode = vi.fn()
    render(<ChangesPanel {...base} onOpenNode={onOpenNode} changes={full} />)
    await userEvent.click(within(screen.getByRole('region', { name: 'Vùng ảnh hưởng' })).getByRole('button', { name: /build/ }))
    expect(onOpenNode).toHaveBeenCalledWith('n:build')
  })

  it('says there is nothing when the tree is clean, and warns when the list was cut', () => {
    const { rerender } = render(<ChangesPanel {...base} changes={emptyChanges()} />)
    expect(screen.getByText('Chưa có thay đổi')).toBeInTheDocument()
    rerender(<ChangesPanel {...base} changes={{ ...full, truncated: true }} />)
    expect(screen.getByText('Danh sách đã bị cắt bớt')).toBeInTheDocument()
  })

  it('hiện vùng ảnh hưởng và test khi xem impact của một node, dù không có tệp nào đổi (A3 #1)', () => {
    const impactView = emptyChanges({
      base: 'last_index', base_commit: null,
      note: 'Ảnh hưởng nếu sửa helper',
      changed_files: [],
      changed_nodes: [gnode('n:helper', 'helper')],
      impacted: [{ node: gnode('n:main', 'main', { file: 'main.py', line_start: 7 }), score: 0.8, hops: 1 }],
      tests: [gnode('n:t', 'test_main calls helper', { kind: 'test', is_test: true, file: 'tests/test_main.py' })]
    })
    render(<ChangesPanel {...base} changes={impactView} />)
    expect(screen.queryByText('Chưa có thay đổi')).not.toBeInTheDocument()
    expect(screen.getByText('Ảnh hưởng nếu sửa helper')).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Nút đang xét' })).toHaveTextContent('helper')
    expect(within(screen.getByRole('region', { name: 'Vùng ảnh hưởng' })).getByText('main')).toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: 'Test liên quan' })).getByText('test_main calls helper')).toBeInTheDocument()
    expect(screen.queryByRole('region', { name: 'Chưa có test' })).not.toBeInTheDocument()
  })

  it('nói rõ khi node không ảnh hưởng tới đâu và không có test', () => {
    const lonely = emptyChanges({ changed_files: [], changed_nodes: [gnode('n:x', 'lonely')], impacted: [], tests: [] })
    render(<ChangesPanel {...base} changes={lonely} />)
    expect(within(screen.getByRole('region', { name: 'Vùng ảnh hưởng' })).getByText('Không có nút nào bị ảnh hưởng')).toBeInTheDocument()
    expect(within(screen.getByRole('region', { name: 'Test liên quan' })).getByText('Không tìm thấy test liên quan')).toBeInTheDocument()
  })

  it('reload button, loading state and error state', async () => {
    const onReload = vi.fn()
    const { rerender } = render(<ChangesPanel {...base} onReload={onReload} changes={null} loading />)
    expect(screen.getByRole('status')).toHaveTextContent('Đang tải')
    rerender(<ChangesPanel {...base} onReload={onReload} changes={null} error="Engine lỗi" />)
    expect(screen.getByRole('alert')).toHaveTextContent('Engine lỗi')
    await userEvent.click(screen.getByRole('button', { name: 'Làm mới' }))
    expect(onReload).toHaveBeenCalled()
  })

  it('offers "Mở mã" only when the handler is given', async () => {
    const onOpenCode = vi.fn()
    const { rerender } = render(<ChangesPanel {...base} changes={full} />)
    expect(screen.queryByRole('button', { name: /Mở mã/ })).not.toBeInTheDocument()
    rerender(<ChangesPanel {...base} onOpenCode={onOpenCode} changes={full} />)
    await userEvent.click(screen.getAllByRole('button', { name: /Mở mã/ })[0])
    expect(onOpenCode).toHaveBeenCalledWith('lib/services/auth_service.dart', undefined)
  })

  it('Wave 2: hiện cảnh báo vỡ cấu trúc (Structural Delta), badge rủi ro 4 bậc + unused_axes, Git Coupling và Verify 4 lớp', async () => {
    const verifyReport = emptyVerificationReport({
      ok: false,
      status: 'fail',
      elapsed_ms: 420,
      structural_delta: {
        status: 'fail',
        issue_count: 1,
        data: {
          touched_files: ['src/auth.ts'], removed_symbols: [], renamed_symbols: [],
          dangling_callers: [{ caller_id: 'src/app.ts::boot#function', caller_label: 'boot', caller_file: 'src/app.ts', line: 14, target_id: 'src/auth.ts::login#function', target_label: 'login', target_file: 'src/auth.ts' }],
          dangling_importers: [], signature_changes: [], new_import_cycles: [], parse_errors: [], suppressed_files: [], elapsed_ms: 12
        }
      },
      lsp_diagnostics: {
        status: 'fail', error_count: 1, warning_count: 0,
        items: [{ file: 'src/app.ts', line: 14, severity: 'error', message: 'Cannot find name login' }]
      },
      architecture_rules: { status: 'pass', new_cycles: [], new_reverse_links: [], total_cycles: 0 },
      targeted_tests: {
        status: 'warn',
        tests: [gnode('tests/auth.test.ts::testLogin#test', 'testLogin', { kind: 'test', is_test: true })],
        test_gaps: [],
        changed_count: 1,
        impacted_count: 1
      }
    })
    const verifyRun = vi.fn(async () => verifyReport)
    installNexgraph({ verify: { run: verifyRun } })
    const onOpenCode = vi.fn()
    const onRunTargetedTests = vi.fn()
    const richChanges = emptyChanges({
      ...full,
      structural_delta: verifyReport.structural_delta.data,
      risk_summary: { level: 'HIGH', direct: 2, impacted: 5, flows: 0, modules: 2, unused_axes: ['no_flows', 'no_tests'] },
      git_coupling: [{ file_a: 'src/auth.ts', file_b: 'src/session.ts', co_changes: 6, changes_a: 10, changes_b: 8, coupling: 0.6 }]
    })

    render(
      <ChangesPanel
        {...base}
        projectId="p1"
        changes={richChanges}
        callResolutionRate={0.94}
        unresolvedRefCount={3}
        onOpenCode={onOpenCode}
        onRunTargetedTests={onRunTargetedTests}
      />
    )

    expect(screen.getByText(/Tỷ lệ phân giải lời gọi: 94%/)).toBeInTheDocument()
    const deltaAlert = screen.getByRole('alert', { name: 'Cảnh báo vỡ cấu trúc' })
    expect(deltaAlert).toHaveTextContent('Nơi gọi bị đứt (1)')
    expect(deltaAlert).toHaveTextContent('boot')

    const riskCard = screen.getByRole('region', { name: 'Mức rủi ro ảnh hưởng' })
    expect(riskCard).toHaveTextContent('HIGH')
    expect(riskCard).toHaveTextContent('chưa có luồng (no_flows)')
    expect(riskCard).toHaveTextContent('chưa có test (no_tests)')

    const couplingRegion = screen.getByRole('region', { name: 'Tệp thường sửa cùng nhau (lịch sử Git)' })
    expect(couplingRegion).toHaveTextContent('src/auth.ts ↔ src/session.ts')
    expect(couplingRegion).toHaveTextContent('6 lần · 60%')

    await userEvent.click(screen.getByRole('button', { name: 'Chạy kiểm chứng' }))
    expect(verifyRun).toHaveBeenCalledWith('p1')
    expect(await screen.findByText('Cannot find name login')).toBeInTheDocument()
    const verifyRegion = screen.getByRole('region', { name: 'Kiểm chứng 4 lớp' })
    await userEvent.click(within(verifyRegion).getByRole('button', { name: 'src/app.ts:14' }))
    expect(onOpenCode).toHaveBeenCalledWith('src/app.ts', 14)
    await userEvent.click(screen.getByRole('button', { name: 'Chạy nhanh tập test bị ảnh hưởng' }))
    expect(onRunTargetedTests).toHaveBeenCalledOnce()
  })

  it('G007: tách lớp phụ thuộc 3 vòng khỏi điểm impact, lọc vòng/quan hệ/HTTP/chữ ký, hủy phản hồi cũ và điều hướng phím', async () => {
    const hitsAll: AffectedResult['hits'] = [
      {
        node: gnode('src/c.ts::callerC#function', 'callerC', { kind: 'function', file: 'src/c.ts', line_start: 10 }),
        depth: 1,
        via_relation: 'CALLS',
        via_file: 'src/c.ts',
        via_line: 14,
        via_target_id: 'src/d.ts::targetD#function',
        path_ids: ['src/c.ts::callerC#function', 'src/d.ts::targetD#function'],
        confidence: 'EXTRACTED',
        compatibility_status: 'confirmed_break',
        compatibility_reason: 'callerC truyền 1 đối số, targetD cần tối thiểu 2 đối số',
        caller_arg_count: 1,
        callee_min_args: 2,
        callee_max_args: 2,
        callee_signature: '(a, b)'
      },
      {
        node: gnode('src/b.ts::callerB#function', 'callerB', { kind: 'function', file: 'src/b.ts', line_start: 20 }),
        depth: 2,
        via_relation: 'CALLS',
        via_file: 'src/b.ts',
        via_line: 25,
        via_target_id: 'src/c.ts::callerC#function',
        path_ids: ['src/b.ts::callerB#function', 'src/c.ts::callerC#function', 'src/d.ts::targetD#function'],
        confidence: 'EXTRACTED',
        compatibility_status: 'needs_review',
        compatibility_reason: 'Lời gọi dùng spread ...args, cần rà soát'
      },
      {
        node: gnode('src/a.ts::callerA#function', 'callerA', { kind: 'function', file: 'src/a.ts', line_start: 30 }),
        depth: 3,
        via_relation: 'IMPORTS',
        via_file: null,
        via_line: null,
        via_target_id: 'src/b.ts::callerB#function',
        path_ids: ['src/a.ts::callerA#function', 'src/b.ts::callerB#function', 'src/c.ts::callerC#function', 'src/d.ts::targetD#function'],
        confidence: 'INFERRED',
        compatibility_status: 'distance_only',
        compatibility_reason: 'Liên kết theo khoảng cách 3 bước'
      }
    ]

    let resolveSecond!: (r: AffectedResult) => void
    const affectedFn = vi.fn()
      // Lần 1: depth=3 mặc định
      .mockResolvedValueOnce({
        seeds: [gnode('src/d.ts::targetD#function', 'targetD', { kind: 'function' })],
        hits: hitsAll,
        total: 3,
        depth: 3,
        relations: ['CALLS', 'IMPORTS'],
        exclude_hubs: false,
        truncated: false
      })
      // Lần 2: khi bấm lọc Vòng 2 -> cố tình trả chậm để kiểm tra hủy phản hồi cũ
      .mockImplementationOnce(() => new Promise<AffectedResult>((r) => { resolveSecond = r }))
      // Lần 3: bật Xuyên HTTP -> trả thêm cạnh HTTP_CALLS
      .mockResolvedValueOnce({
        seeds: [gnode('src/d.ts::targetD#function', 'targetD', { kind: 'function' })],
        hits: [
          ...hitsAll,
          {
            node: gnode('src/fe.ts::fetchOrder#function', 'fetchOrder', { kind: 'function', file: 'src/fe.ts', line_start: 5 }),
            depth: 1,
            via_relation: 'HTTP_CALLS',
            via_file: 'src/fe.ts',
            via_line: 8,
            via_target_id: 'src/d.ts::targetD#function',
            path_ids: ['src/fe.ts::fetchOrder#function', 'src/d.ts::targetD#function'],
            confidence: 'INFERRED',
            compatibility_status: 'distance_only',
            compatibility_reason: 'Cạnh xuyên HTTP'
          }
        ],
        total: 4,
        depth: 2,
        relations: ['CALLS', 'HTTP_CALLS', 'HANDLES'],
        exclude_hubs: false,
        truncated: false
      })
      // Lần 4: tắt Xuyên HTTP -> loại HTTP_CALLS/HANDLES
      .mockResolvedValueOnce({
        seeds: [gnode('src/d.ts::targetD#function', 'targetD', { kind: 'function' })],
        hits: [hitsAll[1]],
        total: 1,
        depth: 2,
        relations: ['CALLS'],
        exclude_hubs: false,
        truncated: false
      })

    installNexgraph({ graph: { affected: affectedFn } })
    const onOpenCode = vi.fn()
    const onOpenNode = vi.fn()
    const panelChanges = emptyChanges({
      changed_nodes: [gnode('src/d.ts::targetD#function', 'targetD', { kind: 'function' })],
      impacted: [{ node: gnode('src/c.ts::callerC#function', 'callerC', { kind: 'function' }), score: 0.9, hops: 1 }]
    })

    render(
      <ChangesPanel
        {...base}
        projectId="p1"
        changes={panelChanges}
        onOpenNode={onOpenNode}
        onOpenCode={onOpenCode}
      />
    )

    // Lớp Phụ thuộc 3 vòng tách riêng với Vùng ảnh hưởng (impact)
    const ringsRegion = screen.getByRole('region', { name: 'Phụ thuộc 3 vòng' })
    expect(await within(ringsRegion).findByRole('button', { name: 'callerC' })).toBeInTheDocument()
    expect(within(ringsRegion).getByRole('button', { name: 'callerB' })).toBeInTheDocument()
    expect(within(ringsRegion).getByRole('button', { name: 'callerA' })).toBeInTheDocument()
    expect(within(ringsRegion).getByText('Lỗi đã xác nhận', { selector: '.changes-compat-badge' })).toBeInTheDocument()
    expect(within(ringsRegion).getByText('Cần rà soát', { selector: '.changes-compat-badge' })).toBeInTheDocument()
    expect(within(ringsRegion).getByText('Theo khoảng cách', { selector: '.changes-compat-badge' })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Vùng ảnh hưởng' })).toBeInTheDocument()

    // Lọc tương thích chữ ký không gắn nhãn chắc chắn gãy theo khoảng cách
    await userEvent.selectOptions(within(ringsRegion).getByLabelText('Tương thích chữ ký'), 'confirmed_break')
    expect(within(ringsRegion).getByRole('button', { name: 'callerC' })).toBeInTheDocument()
    expect(within(ringsRegion).queryByRole('button', { name: 'callerB' })).not.toBeInTheDocument()
    expect(within(ringsRegion).queryByRole('button', { name: 'callerA' })).not.toBeInTheDocument()
    await userEvent.selectOptions(within(ringsRegion).getByLabelText('Tương thích chữ ký'), 'all')

    // Đổi vòng -> request 2 bị treo, bật tiếp Xuyên HTTP -> request 3 thắng, response 2 đến muộn bị bỏ qua
    await userEvent.selectOptions(within(ringsRegion).getByLabelText('Vòng phụ thuộc'), '2')
    await userEvent.click(within(ringsRegion).getByRole('checkbox', { name: 'Xuyên HTTP' }))
    expect(within(ringsRegion).getByText('Đang tính cả cạnh xuyên HTTP')).toBeInTheDocument()
    expect(await within(ringsRegion).findByRole('button', { name: 'callerB' })).toBeInTheDocument()

    resolveSecond({
      seeds: [],
      hits: [{ node: gnode('src/stale.ts::staleHit#function', 'staleHit', { kind: 'function' }), depth: 2, via_relation: 'CALLS', via_file: null, via_line: null, confidence: 'EXTRACTED' }],
      total: 1,
      depth: 2,
      relations: ['CALLS'],
      exclude_hubs: false,
      truncated: false
    })
    expect(within(ringsRegion).queryByRole('button', { name: 'staleHit' })).not.toBeInTheDocument()

    // Tắt Xuyên HTTP -> bỏ HTTP_CALLS/HANDLES khỏi relation_filter
    await userEvent.click(within(ringsRegion).getByRole('checkbox', { name: 'Xuyên HTTP' }))
    expect(within(ringsRegion).queryByText('Đang tính cả cạnh xuyên HTTP')).not.toBeInTheDocument()
    const lastOpts = affectedFn.mock.calls.at(-1)?.[1]
    expect(lastOpts.include_http).toBe(false)
    expect(lastOpts.relation_filter).not.toContain('HTTP_CALLS')
    expect(lastOpts.relation_filter).not.toContain('HANDLES')

    // Bấm vào hit có via_file && via_line -> mở mã nguồn tại đúng dòng
    await userEvent.click(within(ringsRegion).getByRole('button', { name: 'callerB' }))
    expect(onOpenCode).toHaveBeenCalledWith('src/b.ts', 25)

    // Bấm nút path_ids -> mở node tương ứng
    await userEvent.click(within(ringsRegion).getByRole('button', { name: 'Bước đường phụ thuộc: callerC' }))
    expect(onOpenNode).toHaveBeenCalledWith('src/c.ts::callerC#function')
  })

  it('G007: hiển thị role="alert" khi truy vấn affected lỗi và reset khi đổi projectId', async () => {
    const affectedFn = vi.fn()
      .mockRejectedValueOnce(new Error('Không truy vấn được affected'))
      .mockResolvedValueOnce({
        seeds: [gnode('src/p2.ts::fn2#function', 'fn2', { kind: 'function' })],
        hits: [],
        total: 0,
        depth: 3,
        relations: ['CALLS'],
        exclude_hubs: false,
        truncated: false
      })
    installNexgraph({ graph: { affected: affectedFn } })

    const p1Changes = emptyChanges({ changed_nodes: [gnode('src/p1.ts::fn1#function', 'fn1', { kind: 'function' })] })
    const p2Changes = emptyChanges({ changed_nodes: [gnode('src/p2.ts::fn2#function', 'fn2', { kind: 'function' })] })

    const { rerender } = render(<ChangesPanel {...base} projectId="p1" changes={p1Changes} />)
    const ringsRegion = screen.getByRole('region', { name: 'Phụ thuộc 3 vòng' })
    expect(await within(ringsRegion).findByRole('alert')).toHaveTextContent('Không truy vấn được affected')

    rerender(<ChangesPanel {...base} projectId="p2" changes={p2Changes} />)
    await within(ringsRegion).findByText('Không có nút phụ thuộc phù hợp bộ lọc.')
    expect(within(ringsRegion).queryByRole('alert')).not.toBeInTheDocument()
  })

  it('G02/G06: hiện huy hiệu rủi ro cho từng tệp/thư mục, phân biệt chỉ mục test thiếu độ phủ và nhãn bằng chứng test', () => {
    const rich = emptyChanges({
      changed_files: [
        { path: 'src/core/auth.ts', status: 'M', old_path: null },
        { path: 'src/utils/fmt.ts', status: 'A', old_path: null }
      ],
      changed_nodes: [gnode('src/core/auth.ts::login#function', 'login', { file: 'src/core/auth.ts' })],
      tests: [],
      test_gaps: [gnode('src/core/auth.ts::login#function', 'login', { file: 'src/core/auth.ts' })],
      risk_summary: { level: 'HIGH', direct: 1, impacted: 4, flows: 0, modules: 2, unused_axes: ['no_tests'] }
    })

    const { rerender } = render(<ChangesPanel {...base} changes={rich} />)
    const filesRegion = screen.getByRole('region', { name: 'Đã thay đổi' })
    expect(within(filesRegion).getByLabelText('Rủi ro tệp src/core/auth.ts: HIGH')).toBeInTheDocument()
    expect(within(filesRegion).getByLabelText('Rủi ro tệp src/utils/fmt.ts: LOW')).toBeInTheDocument()
    expect(within(filesRegion).getByLabelText('Tóm tắt rủi ro theo thư mục')).toHaveTextContent('src/core')

    const testsRegion = screen.getByRole('region', { name: 'Test liên quan' })
    expect(within(testsRegion).getByText(/Chỉ mục test chưa đủ độ phủ/)).toBeInTheDocument()

    // Khi có test_paths phân loại đường đi: hiển thị nhãn Trực tiếp / Qua caller / Chỉ import
    const withEvidence = {
      ...rich,
      tests: [
        gnode('t1', 't1', { kind: 'test', is_test: true, file: 'tests/t1.spec.ts' }),
        gnode('t2', 't2', { kind: 'test', is_test: true, file: 'tests/t2.spec.ts' }),
        gnode('t3', 't3', { kind: 'file', is_test: true, file: 'tests/t3.spec.ts' })
      ],
      test_paths: [
        { test_id: 't1', evidence_type: 'direct', secondary_paths: [{ evidence_type: 'import_only' }] },
        { test_id: 't2', evidence_type: 'via_caller', via_caller: 'src/ctrl.ts::Controller.create#method' },
        { test_id: 't3', evidence_type: 'import_only' }
      ]
    }
    rerender(<ChangesPanel {...base} changes={withEvidence as never} />)
    expect(within(testsRegion).getByText('Trực tiếp')).toBeInTheDocument()
    expect(within(testsRegion).getByText('+1 đường phụ')).toBeInTheDocument()
    expect(within(testsRegion).getByText('Qua caller')).toBeInTheDocument()
    expect(within(testsRegion).getByText('Chỉ import')).toBeInTheDocument()
  })

  it('G037 G04: hiện hunk, caller cũ từ base khi xoá thuần, fail-closed (__all__.append), taint_delta và không nuốt lỗi verify', async () => {
    const verifyReport: VerifyChanges = {
      ...emptyVerificationReport({
        ok: false,
        status: 'fail',
        elapsed_ms: 145
      }),
      base_sha: '1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      head_sha: '2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
      scope: 'working',
      comparable: true,
      hunks: [
        {
          file: 'src/pay.py',
          base_sha: '1111111aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
          head_sha: '2222222bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          old_start: 10,
          old_lines: 5,
          new_start: 10,
          new_lines: 0,
          hunk_digest: 'abcdef1234567890',
          header: '@@ -10,5 +10,0 @@ def pay(x):'
        }
      ],
      caller_snapshots: [
        {
          symbol_id: 'src/pay.py::pay#function',
          symbol_label: 'pay',
          file: 'src/pay.py',
          line: 10,
          caller_id: 'src/checkout.py::run_checkout#function',
          caller_label: 'run_checkout',
          caller_file: 'src/checkout.py',
          caller_line: 24,
          snapshot_side: 'base',
          caller_still_exists: true,
          target_removed: true,
          pure_deletion: true
        },
        {
          symbol_id: 'src/pay.py::pay#function',
          symbol_label: 'pay',
          file: 'src/pay.py',
          line: 10,
          caller_id: 'src/legacy.py::old_caller#function',
          caller_label: 'old_caller',
          caller_file: 'src/legacy.py',
          caller_line: 8,
          snapshot_side: 'base',
          caller_still_exists: false,
          target_removed: true,
          pure_deletion: true
        }
      ],
      signature_diff: [
        {
          node_id: 'src/billing.py::charge#function',
          label: 'charge',
          file: 'src/billing.py',
          line_start: 15,
          old_signature: 'charge(x)',
          new_signature: 'charge(x, y)',
          breaking_kind: 'arity_required_added',
          fail_closed: false
        },
        {
          node_id: 'src/exports.py::__all__#variable',
          label: '__all__.append(dynamic_fn)',
          file: 'src/exports.py',
          line_start: 3,
          old_signature: '__all__ = ["pay"]',
          new_signature: '__all__.append(dynamic_fn)',
          breaking_kind: 'dynamic_export_unknown',
          fail_closed: true
        }
      ],
      taint_delta: {
        comparable: true,
        rule_version: '2026.1',
        verdict_before: 'NO_FLOW',
        verdict_after: 'REACHES_SINK',
        new_paths: [
          {
            id: 'tp-1',
            source_line: 12,
            sink_line: 48,
            steps: [{ order: 1, kind: 'sink', file: 'src/api.py', line: 48, binding_name: 'exec_sql', in_model: true }],
            sanitizers_hit: [],
            exclusions_preserved: [],
            reaches_sink: true,
            branch_reason: 'Đã bỏ bước làm sạch sanitize_sql trước sink'
          }
        ],
        resolved_paths: [],
        unchanged_count: 1,
        gaps: []
      }
    }

    const verifyRun = vi
      .fn()
      .mockRejectedValueOnce(new Error('Không kết nối được engine verify'))
      .mockResolvedValueOnce(verifyReport)
      .mockResolvedValueOnce({
        ...verifyReport,
        taint_delta: {
          comparable: false,
          incomparable_reason: 'Hai lần phân tích khác phạm vi (file vs project)',
          rule_version: '2026.1',
          new_paths: [],
          resolved_paths: [],
          unchanged_count: 0
        }
      })

    installNexgraph({ verify: { run: verifyRun } })
    const onOpenCode = vi.fn()
    const onOpenHunk = vi.fn()

    render(
      <ChangesPanel
        {...base}
        projectId="p1"
        changes={full}
        onOpenCode={onOpenCode}
        onOpenHunk={onOpenHunk}
      />
    )

    const verifyRegion = screen.getByRole('region', { name: 'Kiểm chứng 4 lớp' })

    // Lỗi verify không bị nuốt
    await userEvent.click(within(verifyRegion).getByRole('button', { name: 'Chạy kiểm chứng' }))
    expect(await within(verifyRegion).findByRole('alert')).toHaveTextContent('Không kết nối được engine verify')

    // Lần chạy thứ 2 trả đầy đủ hunk, caller base, fail-closed và taint_delta
    await userEvent.click(within(verifyRegion).getByRole('button', { name: 'Chạy kiểm chứng' }))
    expect(await within(verifyRegion).findByLabelText('Hunk liên quan')).toBeInTheDocument()

    const hunksBlock = within(verifyRegion).getByLabelText('Hunk liên quan')
    expect(hunksBlock).toHaveTextContent('src/pay.py')
    expect(hunksBlock).toHaveTextContent('Xoá thuần')
    await userEvent.click(within(hunksBlock).getByRole('button', { name: 'Mở hunk' }))
    expect(onOpenHunk).toHaveBeenCalledWith(expect.objectContaining({ file: 'src/pay.py', old_lines: 5, new_lines: 0 }))

    const callersBlock = within(verifyRegion).getByLabelText('Caller cũ từ bản base')
    expect(callersBlock).toHaveTextContent('run_checkout')
    expect(callersBlock).toHaveTextContent('Caller còn tồn tại')
    expect(callersBlock).toHaveTextContent('old_caller')
    expect(callersBlock).toHaveTextContent('Caller cũng đã xoá')
    await userEvent.click(within(callersBlock).getByRole('button', { name: /src\/checkout\.py:24/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/checkout.py', 24)

    const sigBlock = within(verifyRegion).getByLabelText('Sai khác chữ ký & hợp đồng')
    expect(sigBlock).toHaveTextContent('charge(x) → charge(x, y)')
    expect(sigBlock).toHaveTextContent('Thêm tham số bắt buộc')
    expect(sigBlock).toHaveTextContent('Export động — không chắc chắn (fail-closed)')
    expect(sigBlock).toHaveTextContent('Fail-closed · Cần kiểm thủ công')

    const taintBlock = within(verifyRegion).getByLabelText('Chênh lệch dòng dữ liệu')
    expect(taintBlock).toHaveTextContent('Luật v2026.1')
    expect(taintBlock).toHaveTextContent('Dòng 12 → sink 48')
    expect(taintBlock).toHaveTextContent('Thiếu / bỏ sanitizer')
    await userEvent.click(within(taintBlock).getByRole('button', { name: /src\/api\.py:48/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/api.py', 48)

    // Lần chạy thứ 3: hai snapshot khác phạm vi -> báo chưa đối chiếu
    await userEvent.click(within(verifyRegion).getByRole('button', { name: 'Chạy kiểm chứng' }))
    expect(await within(verifyRegion).findByText(/Chưa đối chiếu được dòng dữ liệu/)).toBeInTheDocument()
    expect(within(verifyRegion).getByText(/Hai lần phân tích khác phạm vi/)).toBeInTheDocument()
  })

  it('G037 G09 DocDriftPanel: hiện đủ 4 trạng thái, lọc trạng thái, che giá trị bí mật YAML/JSON và hiển thị lỗi khi error != null', async () => {
    const docReport: DocDriftReport = {
      base_sha: 'aaaa111111111111111111111111111111111111',
      head_sha: 'bbbb222222222222222222222222222222222222',
      comparable: true,
      items: [
        {
          id: 'dd-1',
          kind: 'markdown_link',
          status: 'missing_target',
          doc_file: 'docs/api.md',
          doc_line: 12,
          target_ref: 'pay(x)',
          code_file: null,
          code_line: null,
          reason: 'Hàm pay đã bị xoá khỏi mã nguồn'
        },
        {
          id: 'dd-2',
          kind: 'symbol_ref',
          status: 'renamed',
          doc_file: 'docs/flow.md',
          doc_line: 20,
          target_ref: 'oldHandler',
          code_file: 'src/old.ts',
          code_line: 5,
          candidate_renamed_to: 'src/newHandler.ts',
          reason: 'Symbol được đổi tên sang newHandler'
        },
        {
          id: 'dd-3',
          kind: 'diagram_ref',
          status: 'unindexed',
          doc_file: 'docs/arch.md',
          doc_line: 8,
          target_ref: 'scripts/deploy.sh',
          code_file: null,
          code_line: null,
          reason: 'Tệp ngoài phạm vi lập chỉ mục hiện tại'
        },
        {
          id: 'dd-4',
          kind: 'yaml_json_key_drift',
          status: 'conflict',
          doc_file: 'config/app.yaml',
          doc_line: 4,
          target_ref: 'auth.jwt_secret_key',
          code_file: 'src/config.ts',
          code_line: 19,
          reason: 'Khoá cấu hình YAML đổi tên so với mã đọc cấu hình',
          yaml_json_key_drift: {
            key_path: 'auth.jwt_secret_key',
            change: 'renamed',
            old_key_path: 'auth.secret',
            new_key_path: 'auth.jwt_secret_key',
            values_redacted: true
          }
        }
      ],
      summary: {
        missing_target: 1,
        renamed: 1,
        unindexed: 1,
        conflict: 1,
        yaml_json_key_drift: 1
      }
    }

    const onOpenCode = vi.fn()
    const onRetry = vi.fn()
    const { rerender } = render(
      <DocDriftPanel
        projectId="p1"
        report={docReport}
        onOpenCode={onOpenCode}
        onRetry={onRetry}
      />
    )

    const panel = screen.getByRole('region', { name: 'Sai lệch tài liệu & cấu hình' })
    expect(within(panel).getAllByText('Giá trị bí mật đã được che').length).toBeGreaterThanOrEqual(1)
    expect(within(panel).getByText('auth.secret → auth.jwt_secret_key')).toBeInTheDocument()

    // Lọc từng trạng thái trong 4 trạng thái
    const filterGroup = within(panel).getByRole('group', { name: 'Lọc trạng thái sai lệch' })
    await userEvent.click(within(filterGroup).getByRole('button', { name: /Mất đích/ }))
    expect(within(panel).getByText('Hàm pay đã bị xoá khỏi mã nguồn')).toBeInTheDocument()
    expect(within(panel).queryByText('Symbol được đổi tên sang newHandler')).not.toBeInTheDocument()

    await userEvent.click(within(filterGroup).getByRole('button', { name: /Đổi tên/ }))
    expect(within(panel).getByText('Symbol được đổi tên sang newHandler')).toBeInTheDocument()

    await userEvent.click(within(filterGroup).getByRole('button', { name: /Chưa quét/ }))
    expect(within(panel).getByText(/Nguồn chưa được lập chỉ mục/)).toBeInTheDocument()

    await userEvent.click(within(filterGroup).getByRole('button', { name: /Mâu thuẫn/ }))
    expect(within(panel).getByText('Khoá cấu hình YAML đổi tên so với mã đọc cấu hình')).toBeInTheDocument()
    await userEvent.click(within(panel).getByRole('button', { name: 'Mở mã nguồn' }))
    expect(onOpenCode).toHaveBeenCalledWith('src/config.ts', 19)

    // Trạng thái error != null không nuốt lỗi và có nút Thử lại
    rerender(
      <DocDriftPanel
        projectId="p1"
        report={null}
        error="Lỗi đọc sai lệch tài liệu"
        onRetry={onRetry}
      />
    )
    expect(within(panel).getByRole('alert')).toHaveTextContent('Lỗi đọc sai lệch tài liệu')
    await userEvent.click(within(panel).getByRole('button', { name: 'Thử lại' }))
    expect(onRetry).toHaveBeenCalledOnce()
  })

  it('VerifyCard: docDrift.comparable=false không báo 0 phát hiện, có nút Thử lại khi lỗi, báo lỗi khi thiếu bridge và bọc dòng flexWrap ở sidebar hẹp', async () => {
    const verifyIncomparable: VerifyChanges = {
      ...emptyVerificationReport({ ok: true, status: 'warn', elapsed_ms: 55 }),
      hunks: [
        {
          file: 'src/very/long/path/module.ts',
          old_start: 1,
          old_lines: 3,
          new_start: 1,
          new_lines: 2,
          header: '@@ -1,3 +1,2 @@ export function veryLongSymbolNameThatMightClipAt276px()'
        }
      ],
      doc_drift: {
        comparable: false,
        reason: 'Thiếu snapshot base để đối chiếu tài liệu',
        items: [],
        summary: { missing_target: 0, renamed: 0, unindexed: 0, conflict: 0, yaml_json_key_drift: 0 }
      }
    }

    const verifyRun = vi
      .fn()
      .mockRejectedValueOnce(new Error('Lỗi tạm thời từ engine'))
      .mockResolvedValueOnce(verifyIncomparable)

    installNexgraph({ verify: { run: verifyRun } })
    const { rerender } = render(<ChangesPanel {...base} projectId="p1" changes={full} onOpenHunk={vi.fn()} />)
    const verifyRegion = screen.getByRole('region', { name: 'Kiểm chứng 4 lớp' })

    // Kiểm tra flexWrap & minWidth chống xén chữ trên sidebar ~276px
    expect(verifyRegion.style.flexDirection).toBe('column')
    expect(verifyRegion.style.minWidth).toMatch(/^0(px)?$/)
    const headRow = verifyRegion.querySelector('.verify-layer-head') as HTMLElement
    expect(headRow.style.flexWrap).toBe('wrap')

    // Lỗi lần đầu: hiện alert kèm nút Thử lại nội tuyến, bấm Thử lại chạy tiếp lần 2
    await userEvent.click(within(verifyRegion).getByRole('button', { name: 'Chạy kiểm chứng' }))
    const alertBox = await within(verifyRegion).findByRole('alert')
    expect(alertBox).toHaveTextContent('Lỗi tạm thời từ engine')
    await userEvent.click(within(alertBox).getByRole('button', { name: 'Thử lại' }))

    const docSummary = await within(verifyRegion).findByLabelText('Tóm tắt sai lệch tài liệu')
    expect(docSummary).toHaveTextContent('Chưa đối chiếu được')
    expect(docSummary).toHaveTextContent('Thiếu snapshot base để đối chiếu tài liệu')
    expect(docSummary).not.toHaveTextContent('0 phát hiện')
    expect(docSummary).not.toHaveTextContent('Mất đích 0')

    const hunkRow = within(verifyRegion).getByLabelText('Hunk liên quan').querySelector('.verify-subitem-row') as HTMLElement
    expect(hunkRow.style.flexWrap).toBe('wrap')

    // Thiếu bridge verify.run -> báo lỗi rõ ràng thay vì return im lặng
    installNexgraph({ verify: { run: undefined as never } })
    rerender(<ChangesPanel {...base} projectId="p2" changes={full} />)
    const verifyRegion2 = screen.getByRole('region', { name: 'Kiểm chứng 4 lớp' })
    await userEvent.click(within(verifyRegion2).getByRole('button', { name: 'Chạy kiểm chứng' }))
    expect(await within(verifyRegion2).findByRole('alert')).toHaveTextContent('thiếu bridge verify.run')
  })

  it('B05A-01: phân tích chuỗi JSON thô trong parse_errors thành cảnh báo tiếng Việt dễ đọc có thể mở mã', async () => {
    const onOpenCode = vi.fn()
    const withJsonParseErr = {
      ...full,
      structural_delta: {
        touched_files: ['demo-qa/conflict_demo.ts'],
        removed_symbols: [],
        renamed_symbols: [],
        dangling_callers: [],
        dangling_importers: [],
        signature_changes: [],
        new_import_cycles: [],
        suppressed_files: ['demo-qa/conflict_demo.ts'],
        parse_errors: [
          {
            file: 'demo-qa/conflict_demo.ts',
            kind: 'syntax_error',
            line: null,
            message: '{"error_line": 8, "symbols_extracted": 2, "language": "typescript", "phase": "ast", "message": "Cú pháp lỗi tại dòng 8"}'
          }
        ],
        elapsed_ms: 5
      }
    }

    render(<ChangesPanel {...base} projectId="p-json-err" changes={withJsonParseErr} onOpenCode={onOpenCode} />)
    const deltaAlert = screen.getByRole('alert', { name: 'Cảnh báo vỡ cấu trúc' })
    expect(deltaAlert).toHaveTextContent('Cú pháp lỗi tại dòng 8')
    expect(deltaAlert).toHaveTextContent('TypeScript')
    expect(deltaAlert).toHaveTextContent('phân tích AST')
    expect(deltaAlert).toHaveTextContent('đã trích xuất 2 ký hiệu')
    expect(deltaAlert.textContent).not.toContain('{"error_line"')

    await userEvent.click(within(deltaAlert).getByRole('button', { name: 'demo-qa/conflict_demo.ts:8' }))
    expect(onOpenCode).toHaveBeenCalledWith('demo-qa/conflict_demo.ts', 8)
  })
})
