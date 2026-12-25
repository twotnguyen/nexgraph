// @vitest-environment jsdom

import type { LspDiagnosticsEvent } from '@nexgraph/contracts/api'
import { act, fireEvent, render, renderHook, screen, within } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import {
  lspDiagnosticsToEntries,
  mergeMultiSourceDiagnostics,
  normalizeDiagnosticUri,
  parseSarifToEntries
} from '../../../../main/features/lsp/diagnostics'
import { setLocale } from '../../shared/lib/locale'
import {
  ALL_DIAGNOSTIC_ORIGINS,
  clearDiagnosticsForOrigin,
  filterUnifiedDiagnosticsByOrigins,
  getUnifiedDiagnostics,
  mergeRendererDiagnostics,
  setDiagnosticsForOrigin,
  startDiagnostics,
  useUnifiedDiagnostics
} from './diagnostics'
import { evaluateRuleStudio, parseAstRuleYaml, RuleStudioPanel } from './RuleStudioPanel'

beforeEach(() => {
  setLocale('vi')
})

describe('D05 · RuleStudioPanel & YAML AST rule engine', () => {
  it('phân tích YAML hợp lệ và tách riêng luật lỗi vào rule_errors mà không làm mất luật còn lại', () => {
    const yaml = [
      'id: no-eval',
      'language: typescript',
      'severity: error',
      'category: sast',
      'version: "1.0.0"',
      'message: "Cấm eval"',
      'rule:',
      '  pattern: eval($ARG)',
      '---',
      'id: broken-rule',
      'language: typescript',
      'severity: error',
      'category: sast',
      'version: ""',
      'message: "Thiếu version và đóng ngoặc"',
      'rule:',
      '  pattern: badCall($ARG'
    ].join('\n')

    const parsed = parseAstRuleYaml(yaml)
    expect(parsed.rules).toHaveLength(1)
    expect(parsed.rules[0].id).toBe('no-eval')
    expect(parsed.ruleErrors).toHaveLength(1)
    expect(parsed.ruleErrors[0].rule_id).toBe('broken-rule')

    const scan = evaluateRuleStudio({
      yamlText: yaml,
      positiveCode: 'const r = eval(userInput)',
      negativeCode: 'const doc = "eval(userInput)"'
    })
    expect(scan.rules_evaluated).toBe(1)
    expect(scan.rules_failed).toBe(1)
    expect(scan.findings).toHaveLength(1)
    expect(scan.findings[0].file).toBe('example.positive.ts')
    expect(scan.test_outcomes?.every((t) => t.passed)).toBe(true)
  })

  it('từ chối cấu hình có thẻ hoặc biểu thức thực thi JS không an toàn', () => {
    const dangerous = [
      'id: evil',
      'language: typescript',
      'severity: error',
      'version: "1.0.0"',
      'message: "bad"',
      'pattern: !!js/function "function(){ return 1 }"'
    ].join('\n')
    const parsed = parseAstRuleYaml(dangerous)
    expect(parsed.rules).toHaveLength(0)
    expect(parsed.ruleErrors).toHaveLength(1)
    expect(parsed.ruleErrors[0].error).toContain('JS')
  })

  it('giao diện RuleStudioPanel hiển thị rule_errors, chạy ví dụ dương/âm và đánh dấu ngoại lệ bắt buộc có lý do', () => {
    render(<RuleStudioPanel initialPresetId="partial-error-demo" />)

    // Hiển thị rõ rule_errors nhưng luật hợp lệ vẫn bắt lỗi ở ví dụ dương
    const errorBox = screen.getByRole('alert', { name: 'Lỗi khai báo luật AST' })
    expect(within(errorBox).getByText(/broken-rule-syntax/)).toBeInTheDocument()
    expect(screen.getByText(/Luật hợp lệ: 1/)).toBeInTheDocument()
    expect(screen.getByText(/Luật lỗi: 1/)).toBeInTheDocument()
    expect(screen.getByText(/Phát hiện: 1/)).toBeInTheDocument()

    // Bấm đánh dấu ngoại lệ -> yêu cầu lý do, bỏ trống phải báo lỗi
    fireEvent.click(screen.getByRole('button', { name: 'Đánh dấu ngoại lệ' }))
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận ngoại lệ' }))
    expect(screen.getByText('Phải nhập lý do cụ thể khi đánh dấu ngoại lệ.')).toBeInTheDocument()

    // Nhập lý do hợp lệ -> chuyển sang danh sách đã miễn trừ và gợi ý YAML cục bộ
    fireEvent.change(screen.getByLabelText('Lý do ngoại lệ'), {
      target: { value: 'Đã kiểm soát đầu vào ở tầng router' }
    })
    fireEvent.click(screen.getByRole('button', { name: 'Xác nhận ngoại lệ' }))

    expect(screen.getByText(/Ngoại lệ: 1/)).toBeInTheDocument()
    expect(screen.getByText(/Phát hiện: 0/)).toBeInTheDocument()
    expect(screen.getByLabelText('YAML ngoại lệ gợi ý').textContent).toContain('Đã kiểm soát đầu vào ở tầng router')

    // Kiểm tra sửa lỗi UI/UX: nhãn "Ví dụ âm (hợp lệ, không bắt nhầm)" tách khối block phía trên textarea
    const negativeLabel = screen.getByText('Ví dụ âm (hợp lệ, không bắt nhầm)').closest('label')
    const negativeCaption = screen.getByText('Ví dụ âm (hợp lệ, không bắt nhầm)')
    const negativeTextarea = screen.getByLabelText('Ví dụ âm')
    expect(negativeLabel?.style.display).toBe('block')
    expect(negativeCaption.style.display).toBe('block')
    expect(negativeTextarea.style.display).toBe('block')
    expect(negativeTextarea.style.width).toBe('100%')
  })
})

describe('F08 · Hợp nhất chẩn đoán đa nguồn & lọc không làm mất bằng chứng nguồn khác', () => {
  it('test_diagnostic_preserves_sources: gộp cùng lỗi từ hai nguồn, tách hai rule khác nhau, và lọc nguồn không ghi đè mất origins', () => {
    // 1. Main helper mergeMultiSourceDiagnostics
    const merged = mergeMultiSourceDiagnostics(
      [
        {
          origin: 'parser',
          file: 'src/app.ts',
          range: { start_line: 10, start_col: 5, end_line: 10, end_col: 18 },
          severity: 'error',
          rule_id: 'no-eval',
          message: 'Cấm gọi eval()',
          revision: 'rev-1'
        },
        {
          origin: 'lint',
          file: 'src/app.ts',
          range: { start_line: 10, start_col: 5, end_line: 10, end_col: 18 },
          severity: 'warning',
          rule_id: 'no-eval',
          message: 'ESLint: tránh eval()',
          revision: 'rev-1'
        },
        {
          origin: 'sarif',
          file: 'src/app.ts',
          range: { start_line: 10, start_col: 5, end_line: 10, end_col: 18 },
          severity: 'warning',
          rule_id: 'other-rule',
          message: 'Rule khác tại cùng vị trí',
          revision: 'rev-1'
        }
      ],
      { projectRoot: '/repo', currentRevision: 'rev-1' }
    )

    expect(merged.items).toHaveLength(2)
    const sameFinding = merged.items.find((item) => item.rule_id === 'no-eval')
    const otherRule = merged.items.find((item) => item.rule_id === 'other-rule')
    expect(sameFinding?.origins).toEqual(['parser', 'lint'])
    expect(sameFinding?.source_evidences).toHaveLength(2)
    expect(sameFinding?.severity).toBe('error')
    expect(otherRule?.origins).toEqual(['sarif'])

    // Lọc chỉ theo 'parser' vẫn giữ nguyên origins: ['parser', 'lint'] và source_evidences
    const filteredMain = mergeMultiSourceDiagnostics(
      [
        {
          origin: 'parser',
          file: 'src/app.ts',
          range: { start_line: 10, start_col: 5, end_line: 10, end_col: 18 },
          severity: 'error',
          rule_id: 'no-eval',
          message: 'Cấm gọi eval()'
        },
        {
          origin: 'lint',
          file: 'src/app.ts',
          range: { start_line: 10, start_col: 5, end_line: 10, end_col: 18 },
          severity: 'warning',
          rule_id: 'no-eval',
          message: 'ESLint: tránh eval()'
        }
      ],
      { projectRoot: '/repo', sources: ['parser'] }
    )
    expect(filteredMain.items).toHaveLength(1)
    expect(filteredMain.items[0].origins).toEqual(['parser', 'lint'])
    expect(filteredMain.items[0].source_evidences).toHaveLength(2)
  })

  it('chuẩn hoá URI, chặn path traversal ngoài root, parse SARIF và đánh dấu stale khi lệch revision', () => {
    expect(normalizeDiagnosticUri('/repo', '../secret.ts').inScope).toBe(false)
    expect(normalizeDiagnosticUri('/repo', 'src\\index.ts')).toEqual({
      file: 'src/index.ts',
      inScope: true,
      rawUri: null
    })

    const sarifEntries = parseSarifToEntries(
      {
        version: '2.1.0',
        runs: [
          {
            versionControlProvenance: [{ revisionId: 'old-commit' }],
            results: [
              {
                ruleId: 'sql-inj',
                level: 'error',
                message: { text: 'SQL injection risk' },
                locations: [
                  {
                    physicalLocation: {
                      artifactLocation: { uri: 'src/db.ts' },
                      region: { startLine: 12, startColumn: 3, endLine: 12, endColumn: 20 }
                    }
                  }
                ]
              }
            ]
          }
        ]
      },
      '/repo'
    )
    expect(sarifEntries).toHaveLength(1)

    const lspEntries = lspDiagnosticsToEntries(
      '/repo',
      [
        {
          file: 'src/db.ts',
          diagnostics: [
            {
              range: { start: { line: 11, character: 2 }, end: { line: 11, character: 19 } },
              severity: 1,
              code: 'sql-inj',
              message: 'LSP: unsafe query'
            }
          ]
        }
      ],
      'head-commit'
    )

    const merged = mergeMultiSourceDiagnostics([...sarifEntries, ...lspEntries], {
      projectRoot: '/repo',
      currentRevision: 'head-commit'
    })
    expect(merged.items).toHaveLength(1)
    expect(merged.items[0].origins).toEqual(['sarif', 'lsp'])
    // Có bằng chứng current từ LSP nên working_tree_status là current, còn evidence SARIF vẫn ghi stale: true
    expect(merged.items[0].working_tree_status).toBe('current')
    expect(merged.items[0].source_evidences.find((e) => e.origin === 'sarif')?.stale).toBe(true)

    // Báo cáo SARIF cũ đơn lẻ phải đánh dấu stale, không báo là lỗi mới trên working tree
    const staleOnly = mergeMultiSourceDiagnostics(sarifEntries, {
      projectRoot: '/repo',
      currentRevision: 'head-commit'
    })
    expect(staleOnly.items[0].stale).toBe(true)
    expect(staleOnly.items[0].working_tree_status).toBe('stale')
  })

  it('store đa nguồn trong editor/diagnostics.ts cập nhật từng nguồn không ghi đè mất nguồn khác', () => {
    expect(ALL_DIAGNOSTIC_ORIGINS).toEqual(['lsp', 'scip', 'parser', 'ast_rule', 'sarif', 'lint'])
    for (const origin of ALL_DIAGNOSTIC_ORIGINS) {
      clearDiagnosticsForOrigin('p-multi', origin)
    }

    let emit: (event: LspDiagnosticsEvent) => void = () => {}
    Object.assign(window, {
      nexgraph: {
        lsp: {
          onDiagnostics: (cb: (event: LspDiagnosticsEvent) => void) => {
            emit = cb
            return () => {}
          }
        }
      }
    })
    const stop = startDiagnostics()

    try {
      setDiagnosticsForOrigin(
        'p-multi',
        'parser',
        [
          {
            file: 'src/a.ts',
            range: { start_line: 3, start_col: 1, end_line: 3, end_col: 10 },
            severity: 'error',
            rule_id: 'R-SHARED',
            message: 'Parser error'
          }
        ],
        { currentRevision: 'r1', revision: 'r1' }
      )
      setDiagnosticsForOrigin(
        'p-multi',
        'ast_rule',
        [
          {
            file: 'src/a.ts',
            range: { start_line: 3, start_col: 1, end_line: 3, end_col: 10 },
            severity: 'warning',
            rule_id: 'R-SHARED',
            message: 'AST rule match'
          }
        ],
        { revision: 'r1' }
      )

      // Khi LSP bắn sự kiện mới cho src/a.ts, các nguồn parser và ast_rule vẫn còn nguyên
      act(() => {
        emit({
          projectId: 'p-multi',
          file: 'src/a.ts',
          diagnostics: [
            {
              range: { start: { line: 2, character: 0 }, end: { line: 2, character: 9 } },
              severity: 1,
              code: 'R-SHARED',
              message: 'LSP error'
            }
          ]
        })
      })

      const unified = getUnifiedDiagnostics('p-multi')
      expect(unified.items).toHaveLength(1)
      expect(unified.items[0].origins).toEqual(['lsp', 'parser', 'ast_rule'])
      expect(unified.items[0].source_evidences).toHaveLength(3)

      // Bộ lọc nguồn qua helper hoặc hook vẫn giữ đủ origins & source_evidences
      const filtered = filterUnifiedDiagnosticsByOrigins(unified, ['ast_rule'])
      expect(filtered.items).toHaveLength(1)
      expect(filtered.items[0].origins).toEqual(['lsp', 'parser', 'ast_rule'])

      const { result } = renderHook(() => useUnifiedDiagnostics('p-multi', { sources: ['parser'] }))
      expect(result.current.items).toHaveLength(1)
      expect(result.current.items[0].origins).toEqual(['lsp', 'parser', 'ast_rule'])

      // mergeRendererDiagnostics kiểm chứng tách hai rule khác mã
      const twoRules = mergeRendererDiagnostics([
        { origin: 'parser', file: 'src/b.ts', range: { start_line: 1, start_col: 1 }, rule_id: 'r1', message: 'A' },
        { origin: 'lint', file: 'src/b.ts', range: { start_line: 1, start_col: 1 }, rule_id: 'r2', message: 'B' }
      ])
      expect(twoRules.items).toHaveLength(2)
    } finally {
      stop()
    }
  })

  it('RuleStudioPanel ưu tiên gọi lsp.evaluateRules khi có, hiển thị rule_errors/findings và báo lỗi rõ nếu thất bại', async () => {
    const evaluateRules = vi.fn(async () => ({
      mode: 'rules' as const,
      rules_evaluated: 1,
      rules_failed: 0,
      files_scanned: 4,
      findings: [
        {
          rule_id: 'no-eval-call',
          severity: 'error' as const,
          category: 'sast',
          file: 'src/runner.ts',
          line: 9,
          column: 5,
          message: 'Không dùng eval() trên dữ liệu chưa kiểm soát.',
          matched_text: 'eval(payload)',
          exempted: false,
          exemption_reason: null
        }
      ],
      exempted_findings: [],
      rule_errors: [],
      test_outcomes: [
        { rule_id: 'no-eval-call', case_name: 'positive_studio', passed: true, expected_match: true, actual_matches: 1 }
      ],
      truncated: false,
      elapsed_s: 0.02
    }))
    const astSearch = vi.fn()
    Object.assign(window, { nexgraph: { lsp: { evaluateRules }, graph: { astSearch } } })
    const onOpenLocation = vi.fn()

    render(<RuleStudioPanel projectId="p1" initialPresetId="sast-no-eval" onOpenLocation={onOpenLocation} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Đối chiếu trên dự án (chỉ đọc)' }))
    })
    expect(evaluateRules).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({
        lang: 'typescript',
        limit: 100,
        runTests: true
      })
    )
    expect(astSearch).not.toHaveBeenCalled()
    expect(screen.getByText(/Đã quét 4 tệp/)).toBeInTheDocument()
    const hitBtn = await screen.findByRole('button', { name: /\[no-eval-call\] src\/runner\.ts:9:5/ })
    fireEvent.click(hitBtn)
    expect(onOpenLocation).toHaveBeenCalledWith('src/runner.ts', 9, 5)

    // Báo lỗi rõ ràng khi evaluateRules thất bại
    evaluateRules.mockRejectedValueOnce(new Error('evaluateRules failed'))
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Đối chiếu trên dự án (chỉ đọc)' }))
    })
    expect(await screen.findByRole('alert')).toHaveTextContent('evaluateRules failed')
  })

  it('RuleStudioPanel fallback sang graph.astSearch khi không có lsp.evaluateRules', async () => {
    const astSearch = vi.fn(async () => ({
      matches: [{ file: 'src/unsafe.ts', line: 4, column: 3, text: 'eval(input)' }],
      truncated: false,
      lang: 'typescript',
      elapsed_s: 0.01
    }))
    Object.assign(window, { nexgraph: { graph: { astSearch } } })
    const onOpenLocation = vi.fn()

    render(<RuleStudioPanel projectId="p1" initialPresetId="sast-no-eval" onOpenLocation={onOpenLocation} />)
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Đối chiếu trên dự án (chỉ đọc)' }))
    })
    expect(astSearch).toHaveBeenCalledWith('p1', 'eval($ARG)', { lang: 'typescript', limit: 50 })
    const hitBtn = await screen.findByRole('button', { name: /src\/unsafe\.ts:4:3/ })
    fireEvent.click(hitBtn)
    expect(onOpenLocation).toHaveBeenCalledWith('src/unsafe.ts', 4, 3)
  })
})
