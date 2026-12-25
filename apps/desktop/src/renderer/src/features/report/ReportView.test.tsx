// @vitest-environment jsdom
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DeadCodeReport, GraphNode, GraphReport } from '@nexgraph/contracts/graph-types'
import type { DeadCodeResult, DocDriftReport } from '@nexgraph/contracts/m4-review'
import { installNexgraph } from '../../test-utils'
import { setLocale } from '../../shared/lib/locale'
import { ReportView } from './ReportView'

const gnode = (id: string, label: string): GraphNode => ({ id, kind: 'function', label, qualified_name: label, language: 'python',
  file: 'lib/util.py', line_start: 3, line_end: 9, is_test: false, origin: 'ast', signature: null, community: null })

const report = (over: Partial<GraphReport> = {}): GraphReport => ({
  god_nodes: [{ node: gnode('util.py::helper#function', 'helper'), degree: 12 }],
  communities: [{ id: 'com:0', label: 'Xác thực', size: 7, cohesion: 0.42 }],
  surprising: [{ source: 'login', target: 'cache', source_files: ['a.py', 'b.py'], relation: 'calls', why: 'khác cộng đồng' }],
  questions: [{ question: 'Vì sao helper được gọi nhiều?', why: 'node trung tâm' }],
  benchmark: { corpus_tokens: 100000, graph_tokens: 2000, reduction: 50 },
  truncated: false,
  cycles: { cycles: [], total: 0 },
  freshness: { indexed_at: 1763632800, index_commit: null, head_commit: null, changed_files: 0, stale: false },
  gaps: { isolated: { total: 0, nodes: [] }, ambiguous_edges: { total: 0, edges: [] } },
  ...over
})

const props = () => ({ projectId: 'p1', onOpenNode: vi.fn(), onAsk: vi.fn(), onExportMarkdown: vi.fn(), onExportCommunity: vi.fn() })

describe('ReportView', () => {
  afterEach(() => setLocale('vi'))

  it('DESK-LANG: báo cáo tải theo ngôn ngữ giao diện và tải lại khi đổi ngôn ngữ', async () => {
    setLocale('vi')
    const reportFn = vi.fn(async (_p: string, lang?: 'vi' | 'en') => report({
      questions: [{ question: lang === 'en' ? 'Why is helper called so often?' : 'Vì sao helper được gọi nhiều?', why: '' }]
    }))
    installNexgraph({ graph: { report: reportFn } })
    render(<ReportView {...props()} />)
    expect(await screen.findByRole('button', { name: 'Vì sao helper được gọi nhiều?' })).toBeInTheDocument()
    expect(reportFn).toHaveBeenLastCalledWith('p1', 'vi')

    act(() => setLocale('en'))
    expect(await screen.findByRole('button', { name: 'Why is helper called so often?' })).toBeInTheDocument()
    expect(reportFn).toHaveBeenLastCalledWith('p1', 'en')
  })

  it('báo cáo hiện node trung tâm và mở node khi bấm', async () => {
    installNexgraph({ graph: { report: vi.fn(async () => report()) } })
    const p = props()
    render(<ReportView {...p} />)
    await userEvent.click(await screen.findByRole('button', { name: 'helper' }))
    expect(p.onOpenNode).toHaveBeenCalledWith('util.py::helper#function')
    expect(screen.getByText('Hàm')).toBeInTheDocument()
    expect(document.querySelectorAll('.report-view wbr').length).toBeGreaterThan(0)
    expect(screen.getByText('Xác thực')).toBeInTheDocument()
    expect(screen.getByText(/login/)).toBeInTheDocument()
    expect(screen.getByText(/50/)).toBeInTheDocument()
  })

  it('bấm câu hỏi gợi ý chạy Hỏi graph, nút Xuất Markdown gọi callback', async () => {
    installNexgraph({ graph: { report: vi.fn(async () => report()) } })
    const p = props()
    render(<ReportView {...p} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Vì sao helper được gọi nhiều?' }))
    expect(p.onAsk).toHaveBeenCalledWith('Vì sao helper được gọi nhiều?')
    await userEvent.click(screen.getByRole('button', { name: 'Xuất Markdown' }))
    expect(p.onExportMarkdown).toHaveBeenCalled()
  })

  it('mỗi dòng cộng đồng có nút xuất đúng id và nhãn của cộng đồng đó', async () => {
    installNexgraph({ graph: { report: vi.fn(async () => report({
      communities: [
        { id: 'com:0', label: 'Xác thực', size: 7, cohesion: 0.42 },
        { id: 'com:3', label: 'Thanh toán', size: 4, cohesion: 0.7 }
      ]
    })) } })
    const p = props()
    render(<ReportView {...p} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Xuất cộng đồng Xác thực' }))
    expect(p.onExportCommunity).toHaveBeenCalledWith('com:0', 'Xác thực')
    await userEvent.click(screen.getByRole('button', { name: 'Xuất cộng đồng Thanh toán' }))
    expect(p.onExportCommunity).toHaveBeenLastCalledWith('com:3', 'Thanh toán')
  })

  it('ẩn mục benchmark khi null và hiện lỗi engine', async () => {
    const reportFn = vi.fn().mockResolvedValueOnce(report({ benchmark: null })).mockRejectedValueOnce({ code: 'not_indexed', message: 'Chưa lập chỉ mục' })
    installNexgraph({ graph: { report: reportFn } })
    const { unmount } = render(<ReportView {...props()} />)
    await screen.findByText('Xác thực')
    expect(screen.queryByText('Mức giảm token')).toBeNull()
    unmount()
    render(<ReportView {...props()} />)
    expect(await screen.findByRole('alert')).toHaveTextContent('Chưa lập chỉ mục')
  })

  it('hiện vòng import, độ mới và lỗ hổng tri thức', async () => {
    const lonely = gnode('util.py::lonely#function', 'lonely')
    installNexgraph({ graph: { report: vi.fn(async () => report({
      cycles: { cycles: [{ files: ['a.py', 'b.py'], size: 2 }], total: 1 },
      freshness: { indexed_at: 1763632800, index_commit: 'aaaaaaa', head_commit: 'bbbbbbb', changed_files: 3, stale: true },
      gaps: { isolated: { total: 1, nodes: [lonely] }, ambiguous_edges: { total: 4, edges: [] } }
    })) } })
    const p = props()
    render(<ReportView {...p} />)
    expect(await screen.findByText('a.py → b.py')).toBeInTheDocument()
    expect(screen.getByText(/Graph cũ hơn mã nguồn: 3 tệp đã đổi/)).toBeInTheDocument()
    expect(screen.getByText(/4 cạnh chưa chắc chắn/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'lonely' }))
    expect(p.onOpenNode).toHaveBeenCalledWith('util.py::lonely#function')
  })

  it('không có vòng import thì báo rõ, graph mới thì không cảnh báo', async () => {
    installNexgraph({ graph: { report: vi.fn(async () => report()) } })
    render(<ReportView {...props()} />)
    expect(await screen.findByText('Không có vòng import giữa các tệp.')).toBeInTheDocument()
    expect(screen.queryByText(/Graph cũ hơn mã nguồn/)).not.toBeInTheDocument()
  })

  it('hiện cảnh báo của báo cáo (ví dụ benchmark không chạy được)', async () => {
    installNexgraph({ graph: { report: vi.fn(async () => report({
      benchmark: null, warnings: ['Không chạy được benchmark của báo cáo (RuntimeError: nổ)']
    })) } })
    render(<ReportView {...props()} />)
    expect(await screen.findByText(/Không chạy được benchmark của báo cáo/)).toBeInTheDocument()
  })

  it('GUI-07: định dạng dấu backtick thành thẻ code, Việt hóa loại cạnh và hiện chú thích phân biệt số nút', async () => {
    installNexgraph({ graph: { report: vi.fn(async () => report({
      surprising: [{ source: 'login', target: 'login_user', source_files: ['app.py', 'service.py'], relation: 'calls', why: 'nút ngoại vi `login` bất ngờ chạm tới hub `login_user`' }],
      questions: [{ question: 'Vì sao `login` gọi `login_user`?', why: '`login` có 1 cạnh INFERRED' }]
    })) } })
    render(<ReportView {...props()} />)
    const note = await screen.findByRole('note')
    expect(note.textContent).toContain('Tổng quan')
    const view = document.querySelector('.report-view') as HTMLElement
    expect(view.textContent).not.toContain('`')
    expect([...view.querySelectorAll('code')].map((el) => el.textContent)).toContain('login_user')
    expect(screen.getByText('gọi')).toBeInTheDocument()
  })

  it('CH-11: liệt kê chi tiết các cạnh chưa chắc chắn (ambiguous_edges.edges) mở rộng được và mở nút khi bấm', async () => {
    installNexgraph({ graph: { report: vi.fn(async () => report({
      gaps: {
        isolated: { total: 0, nodes: [] },
        ambiguous_edges: {
          total: 2,
          edges: [{
            id: 77,
            source: 'src/a.py::caller#function',
            target: 'src/b.py::callee#function',
            type: 'CALLS',
            subtype: 'dynamic_call',
            confidence: 'AMBIGUOUS',
            confidence_score: 0.55,
            origin: 'resolver',
            evidence: { file: 'src/a.py', line: 42, col: null }
          }]
        }
      }
    })) } })
    const p = props()
    render(<ReportView {...p} />)
    const summary = await screen.findByText(/2 cạnh chưa chắc chắn/)
    await userEvent.click(summary)
    expect(screen.getByText('0.55')).toBeInTheDocument()
    expect(screen.getByText('src/a.py:42')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'caller' }))
    expect(p.onOpenNode).toHaveBeenCalledWith('src/a.py::caller#function')
    await userEvent.click(screen.getByRole('button', { name: 'callee' }))
    expect(p.onOpenNode).toHaveBeenCalledWith('src/b.py::callee#function')
  })

  it('Wave 2: hiện kiểm toán đa cạnh, siêu cạnh, điểm sức khoẻ kiến trúc + anti-patterns và mã chết', async () => {
    const onOpenCode = vi.fn()
    installNexgraph({
      graph: {
        report: vi.fn(async () => report({
          diagnostics: {
            schema_version: 1,
            node_count: 100,
            raw_edge_count: 250,
            hyperedge_count: 2,
            self_loop_edges: 0,
            unverified_node_count: 3,
            unresolved_ref_count: 7,
            parse_error_count: 0,
            directed_unique_endpoint_pairs: 210,
            directed_same_endpoint_collapsed_edges: 40,
            undirected_unique_endpoint_pairs: 200,
            undirected_same_endpoint_collapsed_edges: 50,
            same_endpoint_group_count: 12,
            relation_variant_groups: 5,
            source_location_variant_groups: 7,
            top_examples: [{ source: 'src/a.py::fnA#function', target: 'src/b.py::fnB#function', edge_count: 4, relations: ['CALLS', 'IMPORTS'], lines: [10, 20] }]
          },
          hyperedge_count: 1,
          hyperedges: [{
            id: 'he:checkout', label: 'Luồng thanh toán', relation: 'COORDINATES',
            nodes: ['src/a.py::fnA#function', 'src/b.py::fnB#function'],
            confidence: 'INFERRED', confidence_score: 0.85, origin: 'llm', rationale: 'Cùng xử lý đơn hàng', file: 'src/a.py'
          }]
        }))
      },
      report: {
        health: vi.fn(async () => ({
          score: 82,
          grade: 'B' as const,
          metrics: {
            total_files: 20, total_symbols: 100, cycle_count: 1, cycle_file_ratio: 0.1, avg_cohesion: 0.65,
            god_node_count: 1, god_node_ratio: 0.01, orphan_module_count: 0, orphan_module_ratio: 0, dead_code_count: 2, dead_code_ratio: 0.02
          },
          breakdown: {
            cycles: { score: 85, penalty: 15, weight: 0.25 },
            cohesion: { score: 80, penalty: 20, weight: 0.2 },
            god_nodes: { score: 90, penalty: 10, weight: 0.2 },
            orphan_modules: { score: 100, penalty: 0, weight: 0.15 },
            dead_code: { score: 92, penalty: 8, weight: 0.2 }
          },
          anti_patterns: [{ kind: 'god_node', severity: 'high' as const, title: 'Nút quá tải', message: 'OrderService quá nhiều liên kết', file: 'src/order.ts', line: 15, node_id: 'src/order.ts::OrderService#class' }]
        })),
        deadCode: vi.fn(async () => ({
          items: [{ node_id: 'src/legacy.ts::oldFn#function', label: 'oldFn', qualified_name: 'oldFn', kind: 'function', file: 'src/legacy.ts', line_start: 8, line_end: 14, reason: 'in-degree 0' }],
          total: 1,
          scanned_symbols: 100,
          filtered_out: { tests_and_entrypoints: 10, exported: 20, overrides: 5, implements_and_builtins: 4 }
        }))
      }
    })
    const p = props()
    render(<ReportView {...p} onOpenCode={onOpenCode} />)

    const audit = await screen.findByRole('region', { name: 'Kiểm toán đa cạnh & toàn vẹn' })
    expect(audit).toHaveTextContent('12')
    expect(audit).toHaveTextContent('40')
    expect(audit).toHaveTextContent('7')
    await userEvent.click(screen.getByText('Top 1 cặp nút đa quan hệ'))
    await userEvent.click(screen.getAllByRole('button', { name: 'fnA' })[0])
    expect(p.onOpenNode).toHaveBeenCalledWith('src/a.py::fnA#function')

    await userEvent.click(screen.getByText('Quan hệ nhóm (Siêu cạnh) (1)'))
    expect(screen.getByText('Luồng thanh toán')).toBeInTheDocument()

    const healthRegion = await screen.findByRole('region', { name: 'Điểm sức khoẻ kiến trúc' })
    expect(healthRegion).toHaveTextContent('82/100')
    expect(healthRegion).toHaveTextContent('(B)')
    expect(healthRegion).toHaveTextContent('5 chiều')
    expect(healthRegion).toHaveTextContent('Nâng cấp')
    expect(healthRegion.querySelector('.health-score-badge')).toHaveAttribute('title', expect.stringContaining('5 chiều'))
    expect(screen.getByText(/Điểm cô lập ở Báo cáo chỉ đếm nút tách rời hoàn toàn/)).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'src/order.ts:15' }))
    expect(onOpenCode).toHaveBeenCalledWith('src/order.ts', 15)

    await userEvent.click(await screen.findByText(/Mã chết tiềm năng \(1 \/ 100 symbol quét\)/))
    await userEvent.click(screen.getByRole('button', { name: 'oldFn' }))
    expect(onOpenCode).toHaveBeenLastCalledWith('src/legacy.ts', 8)
  })

  it('M4: nhúng PinnedReportBundle trong ReportView để xem mục ghim và xuất gói HTML/DOCX/PDF', async () => {
    const exportBundle = vi.fn(async (_pid: string, format: 'html' | 'docx' | 'pdf') => ({
      format,
      path: `/tmp/demo-bundle.${format}`
    }))
    const onOpenView = vi.fn()
    installNexgraph({
      graph: { report: vi.fn(async () => report()) },
      report: {
        pins: vi.fn(async () => ({
          items: [
            {
              id: 7,
              project_id: 'p1',
              view_id: 'history',
              title: 'Lịch sử Git: 2 hotspot',
              kind: 'metrics' as const,
              data: { total_commits: 5 },
              created_at: 1_760_000_000_000
            }
          ]
        })),
        exportBundle
      }
    })
    render(<ReportView {...props()} projectName="demo" onOpenView={onOpenView} />)
    expect(await screen.findByText('Lịch sử Git: 2 hotspot')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Mở tab' }))
    expect(onOpenView).toHaveBeenCalledWith('history')
    await userEvent.click(screen.getByRole('button', { name: /Xuất HTML/ }))
    expect(exportBundle).toHaveBeenCalledWith('p1', 'html', { title: 'demo', lang: expect.any(String) })
  })

  it('xử lý an toàn khi Engine trả về câu hỏi gợi ý question = null', async () => {
    installNexgraph({
      graph: {
        report: vi.fn(async () => report({
          questions: [{ question: null as unknown as string, why: 'Chưa đủ tín hiệu để sinh câu hỏi.' }]
        }))
      }
    })
    render(<ReportView {...props()} />)
    expect(await screen.findByText('Chưa đủ tín hiệu để sinh câu hỏi.')).toBeInTheDocument()
  })

  it('G009 A08: hiển thị phân rã 5 trục, công thức, xu hướng và McCabe (null khi chưa hỗ trợ)', async () => {
    const onOpenCode = vi.fn()
    installNexgraph({
      graph: { report: vi.fn(async () => report()) },
      report: {
        health: vi.fn(async () => ({
          score: 88,
          grade: 'B' as const,
          formula_version: '1.1.0',
          trend: { available: true, delta: 4, previous_score: 84, excluded_cancelled_runs: 1 },
          complexity: {
            status: 'unmeasured',
            average: null,
            max: null,
            measured_symbols: 0,
            unmeasured_symbols: 3,
            unsupported_languages: ['cobol'],
            hotspots: []
          },
          metrics: {
            total_files: 6, total_symbols: 20, cycle_count: 1, cycle_file_ratio: 0.33, avg_cohesion: 0.8,
            god_node_count: 0, god_node_ratio: 0, orphan_module_count: 1, orphan_module_ratio: 0.16, dead_code_count: 0, dead_code_ratio: 0
          },
          breakdown: {
            cycles: {
              score: 70, penalty: 30, weight: 0.25, weighted_penalty: 7.5,
              files: ['src/a.py', 'src/b.py'],
              items: [{ file: 'src/a.py', line: 1, node_id: 'src/a.py#file', label: 'a.py → b.py', detail: 'Vòng 2 tệp' }]
            },
            cohesion: { score: 80, penalty: 20, weight: 0.25, weighted_penalty: 5, files: [], items: [] },
            god_nodes: { score: 100, penalty: 0, weight: 0.2, weighted_penalty: 0, files: [], items: [] },
            orphan_modules: { score: 90, penalty: 10, weight: 0.15, weighted_penalty: 1.5, files: ['src/orphan.py'], items: [] },
            dead_code: { score: 100, penalty: 0, weight: 0.15, weighted_penalty: 0, files: [], items: [] }
          },
          anti_patterns: []
        }))
      }
    })
    render(<ReportView {...props()} onOpenCode={onOpenCode} />)

    const healthRegion = await screen.findByRole('region', { name: 'Điểm sức khoẻ kiến trúc' })
    expect(healthRegion).toHaveTextContent('Công thức v1.1.0')
    expect(healthRegion).toHaveTextContent('Xu hướng: +4 (trước: 84)')

    const complexityRegion = screen.getByRole('region', { name: 'Độ phức tạp McCabe' })
    expect(complexityRegion).toHaveTextContent('Chưa đo / Chưa hỗ trợ')
    expect(complexityRegion).toHaveTextContent('cobol')
    expect(complexityRegion).not.toHaveTextContent('100/100')

    await userEvent.click(screen.getByRole('button', { name: /Vòng import.*70\/100/ }))
    const detail = screen.getByRole('region', { name: 'Chi tiết trục sức khỏe' })
    expect(detail).toHaveTextContent('Trừ 30')
    await userEvent.click(screen.getByRole('button', { name: 'src/a.py:1' }))
    expect(onOpenCode).toHaveBeenCalledWith('src/a.py', 1)
  })

  it('G035 F09: bảng ứng viên mã ít dùng, bật/tắt Miễn trừ (Exempted) kèm lý do và so sánh 2 đoạn AST clone', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const m4DeadCode: DeadCodeResult = {
      candidates: [
        {
          node_id: 'src/legacy.ts::unusedHelper#function',
          label: 'unusedHelper',
          qualified_name: 'unusedHelper',
          kind: 'function',
          file: 'src/legacy.ts',
          line_start: 10,
          line_end: 22,
          reason: 'zero_callers',
          reachability_score: 0.0,
          complexity: 7,
          confidence: 'INFERRED'
        }
      ],
      exempted: [
        {
          node_id: 'src/hooks.ts::onDynamicCallback#function',
          label: 'onDynamicCallback',
          qualified_name: 'onDynamicCallback',
          kind: 'function',
          file: 'src/hooks.ts',
          line_start: 5,
          line_end: 12,
          reason: 'callback',
          exemption_reason: 'callback',
          detail: 'Đăng ký qua bảng sự kiện reflection'
        }
      ],
      cloneClusters: [
        {
          cluster_id: 'clone-1',
          similarity: 0.91,
          exact: false,
          token_count: 42,
          members: [
            {
              node_id: 'src/a.ts::computeA#function',
              label: 'computeA',
              file: 'src/a.ts',
              line_start: 1,
              line_end: 8,
              snippet_preview: 'function computeA(x: number) {\n  return x * 2 + 1;\n}'
            },
            {
              node_id: 'src/b.ts::computeB#function',
              label: 'computeB',
              file: 'src/b.ts',
              line_start: 12,
              line_end: 19,
              snippet_preview: 'function computeB(y: number) {\n  return y * 2 + 1;\n}'
            }
          ]
        }
      ],
      total: 1,
      scanned_symbols: 48,
      mode: 'full',
      filtered_out: {
        tests_and_entrypoints: 5,
        exported: 8,
        overrides: 2,
        implements_and_builtins: 1
      }
    }

    installNexgraph({
      graph: { report: vi.fn(async () => report()) },
      report: {
        deadCode: vi.fn(async () => m4DeadCode as unknown as DeadCodeReport)
      }
    })
    render(<ReportView {...props()} onOpenCode={onOpenCode} />)

    const panel = await screen.findByRole('region', { name: 'Mã ít dùng & Clone AST' })
    expect(within(panel).getByRole('button', { name: 'unusedHelper' })).toBeInTheDocument()
    expect(within(panel).queryByRole('region', { name: 'Danh sách miễn trừ (Exempted)' })).not.toBeInTheDocument()

    // Bật bộ lọc Miễn trừ (Exempted)
    const exemptToggle = within(panel).getByRole('checkbox', { name: /Miễn trừ \(Exempted\)/ })
    await user.click(exemptToggle)
    const exemptRegion = await within(panel).findByRole('region', { name: 'Danh sách miễn trừ (Exempted)' })
    expect(exemptRegion).toHaveTextContent('Callback')
    expect(exemptRegion).toHaveTextContent('onDynamicCallback')
    expect(exemptRegion).toHaveTextContent('Đăng ký qua bảng sự kiện reflection')

    // Kiểm tra cụm clone AST & khung so sánh 2 đoạn
    const clonesRegion = within(panel).getByRole('region', { name: 'Cụm clone AST & So sánh 2 đoạn' })
    expect(clonesRegion).toHaveTextContent('Tương đồng cấu trúc 91%')
    const compareBox = within(clonesRegion).getByLabelText('So sánh 2 đoạn AST clone')
    expect(compareBox).toHaveTextContent('computeA')
    expect(compareBox).toHaveTextContent('computeB')
    expect(compareBox).toHaveTextContent('function computeA(x: number)')
    expect(compareBox).toHaveTextContent('function computeB(y: number)')

    await user.click(within(compareBox).getByRole('button', { name: 'computeA' }))
    expect(onOpenCode).toHaveBeenCalledWith('src/a.ts', 1)
  })

  it('G035 F09: hiển thị role="alert" khi report.deadCode lỗi và cuộn gọn khi có 50+ cụm clone AST', async () => {
    const user = userEvent.setup()
    installNexgraph({
      graph: { report: vi.fn(async () => report()) },
      report: {
        deadCode: vi.fn(async () => {
          throw new Error('dead-code endpoint unavailable')
        })
      }
    })
    const { unmount } = render(<ReportView {...props()} />)
    const errPanel = await screen.findByRole('region', { name: 'Mã ít dùng & Clone AST' })
    expect(await within(errPanel).findByRole('alert')).toHaveTextContent('dead-code endpoint unavailable')
    unmount()

    const manyClusters: DeadCodeResult = {
      candidates: [],
      exempted: [],
      cloneClusters: Array.from({ length: 52 }, (_, i) => ({
        cluster_id: `cluster-${i + 1}`,
        similarity: i === 51 ? 1.0 : 0.85,
        exact: i === 51,
        token_count: 24,
        members: [
          {
            node_id: `src/f${i}.ts::fnA${i + 1}#function`,
            label: `fnA${i + 1}`,
            file: `src/f${i}.ts`,
            line_start: 1,
            line_end: 5,
            snippet_preview: `export function fnA${i + 1}() { return ${i + 1}; }`
          },
          {
            node_id: `src/g${i}.ts::fnB${i + 1}#function`,
            label: `fnB${i + 1}`,
            file: `src/g${i}.ts`,
            line_start: 10,
            line_end: 14,
            snippet_preview: `export function fnB${i + 1}() { return ${i + 1}; }`
          }
        ]
      })),
      total: 0,
      scanned_symbols: 200
    }
    installNexgraph({
      graph: { report: vi.fn(async () => report()) },
      report: {
        deadCode: vi.fn(async () => manyClusters as unknown as DeadCodeReport)
      }
    })
    render(<ReportView {...props()} />)
    const panel = await screen.findByRole('region', { name: 'Mã ít dùng & Clone AST' })
    const clusterList = within(panel).getByLabelText('Danh sách cụm clone AST')
    expect(clusterList.style.maxHeight).toBe('136px')
    expect(clusterList.style.overflowY).toBe('auto')
    const select = within(panel).getByRole('combobox', { name: 'Chọn cụm clone AST' })
    await user.selectOptions(select, 'cluster-52')
    const compareBox = within(panel).getByLabelText('So sánh 2 đoạn AST clone')
    expect(compareBox).toHaveTextContent('fnA52')
    expect(compareBox).toHaveTextContent('fnB52')
  })

  it('G037 G09: mục Báo cáo › Sai lệch hiển thị DocDriftPanel, mở Diff/Code, không nuốt lỗi và cho thử lại', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const onOpenHunk = vi.fn()
    const onOpenView = vi.fn()
    const driftReport: DocDriftReport = {
      base_sha: '1111111aaaaaaa',
      head_sha: '2222222bbbbbbb',
      comparable: true,
      items: [
        {
          id: 'drift-1',
          kind: 'yaml_json_key_drift',
          status: 'conflict',
          doc_file: 'config/app.yaml',
          doc_line: 12,
          target_ref: 'auth.jwt.issuer',
          code_file: 'src/auth/config.ts',
          code_line: 8,
          base_sha: '1111111aaaaaaa',
          head_sha: '2222222bbbbbbb',
          reason: 'Đổi đường dẫn khoá YAML từ auth.jwt.secret_old sang auth.jwt.issuer',
          yaml_json_key_drift: {
            key_path: 'auth.jwt.issuer',
            change: 'renamed',
            old_key_path: 'auth.jwt.secret_old',
            new_key_path: 'auth.jwt.issuer',
            values_redacted: true
          }
        },
        {
          id: 'drift-2',
          kind: 'markdown_link',
          status: 'unindexed',
          doc_file: 'docs/guide.md',
          doc_line: 4,
          target_ref: 'docs/external-spec.md',
          reason: 'Tài liệu đích chưa nằm trong phạm vi chỉ mục.'
        }
      ],
      summary: {
        missing_target: 0,
        renamed: 0,
        unindexed: 1,
        conflict: 1,
        yaml_json_key_drift: 1
      }
    }

    const docDriftFn = vi
      .fn()
      .mockRejectedValueOnce(new Error('doc-drift service down'))
      .mockResolvedValueOnce(driftReport)

    installNexgraph({
      graph: { report: vi.fn(async () => report()) },
      verify: { docDrift: docDriftFn }
    })

    render(
      <ReportView
        {...props()}
        onOpenCode={onOpenCode}
        onOpenHunk={onOpenHunk}
        onOpenView={onOpenView}
      />
    )

    const driftTab = await screen.findByRole('tab', { name: /Sai lệch/ })
    await user.click(driftTab)

    // Không nuốt lỗi verify.docDrift: hiện role="alert" và nút Thử lại
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('doc-drift service down')
    await user.click(screen.getByRole('button', { name: 'Thử lại' }))

    const driftPanel = await screen.findByRole('region', { name: /Sai lệch tài liệu/ })
    expect(driftPanel).toHaveTextContent('auth.jwt.issuer')
    expect(driftPanel).toHaveTextContent('Giá trị bí mật đã được che')
    expect(driftPanel).toHaveTextContent('Nguồn chưa được lập chỉ mục')

    await user.click(within(driftPanel).getByRole('button', { name: 'config/app.yaml:12' }))
    expect(onOpenCode).toHaveBeenCalledWith('config/app.yaml', 12)

    await user.click(within(driftPanel).getAllByRole('button', { name: 'Xem hunk' })[0])
    expect(onOpenHunk).toHaveBeenCalledWith({
      file: 'src/auth/config.ts',
      base_sha: '1111111aaaaaaa',
      head_sha: '2222222bbbbbbb'
    })

    await user.click(screen.getByRole('button', { name: /Mở Vùng ảnh hưởng/ }))
    expect(onOpenView).toHaveBeenCalledWith('changes')
  })
})