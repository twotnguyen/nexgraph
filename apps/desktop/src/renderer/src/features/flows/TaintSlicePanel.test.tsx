// @vitest-environment jsdom
import type {
  TaintSimulationResult,
  TaintSliceResult,
  TaintTraceResult
} from '@nexgraph/contracts/m3-analysis'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { TaintSlicePanel, WHAT_IF_DISCLAIMER_TEXT } from './TaintSlicePanel'

afterEach(() => {
  cleanup()
})

const sampleTrace = (): TaintTraceResult => ({
  verdict: 'FOUND',
  scope: 'project',
  simulated: false,
  budget: { max_depth: 12, max_paths: 50, exhausted: false },
  paths: [
    {
      id: 'path-orig-1',
      source_line: 1,
      sink_line: 4,
      sanitizers_hit: ['clean'],
      exclusions_preserved: ['obj.a'],
      reaches_sink: true,
      branch_reason: 'Nhánh !ok không gọi clean(y)',
      steps: [
        { order: 0, kind: 'source', file: 'src/flow.ts', line: 1, binding_name: 'x', in_model: true },
        { order: 1, kind: 'assign', file: 'src/flow.ts', line: 2, binding_name: 'y', in_model: true },
        {
          order: 2,
          kind: 'property_access',
          file: 'src/flow.ts',
          line: 4,
          binding_name: 'obj',
          property_path: ['b'],
          exclusions: ['obj.a'],
          branch_condition: '!ok',
          in_model: true
        },
        { order: 3, kind: 'sink', file: 'src/flow.ts', line: 4, binding_name: 'display', in_model: true }
      ]
    },
    {
      id: 'path-orig-2',
      source_line: 1,
      sink_line: 6,
      sanitizers_hit: [],
      exclusions_preserved: [],
      reaches_sink: true,
      steps: [
        { order: 0, kind: 'source', file: 'src/flow.ts', line: 1, binding_name: 'x', in_model: true },
        { order: 1, kind: 'unknown_boundary', file: 'src/flow.ts', line: 5, binding_name: 'extFn', in_model: false }
      ]
    }
  ],
  gaps: [
    {
      kind: 'out_of_model_call',
      file: 'src/flow.ts',
      line: 5,
      symbol: 'extFn',
      detail: 'Lời gọi hàm ngoài mô hình tĩnh'
    }
  ]
})

const sampleSlice = (direction: TaintSliceResult['direction'] = 'backward'): TaintSliceResult => ({
  anchor: {
    file: 'src/flow.ts',
    line: 4,
    col: 2,
    binding_name: 'y',
    scope_id: 'fn:demo'
  },
  direction,
  included_lines: [1, 2, 4],
  excluded_lines: [3],
  definitions: [
    { order: 0, kind: 'source', file: 'src/flow.ts', line: 1, binding_name: 'x', in_model: true }
  ],
  usages: [
    { order: 1, kind: 'sink', file: 'src/flow.ts', line: 4, binding_name: 'y', in_model: true }
  ],
  control_conditions: [
    { line: 3, condition: 'ok', branch: 'false' }
  ],
  cfg_nodes: [
    { id: 'n1', label: 'entry', kind: 'entry', file: 'src/flow.ts', line_start: 1, line_end: 2, dominator_id: null, post_dominator_id: 'n3' },
    { id: 'n3', label: 'exit', kind: 'exit', file: 'src/flow.ts', line_start: 4, line_end: 4, dominator_id: 'n1', post_dominator_id: null }
  ],
  partial_cfg: false,
  missing_reason: null
})

describe('TaintSlicePanel', () => {
  it('chọn nguồn/đích, hiển thị bước taint với exclusions_preserved và khoảng mù (gaps)', async () => {
    const onTrace = vi.fn(async () => sampleTrace())
    const onOpenCode = vi.fn()

    render(
      <TaintSlicePanel
        projectId="p1"
        candidates={[
          { id: 'input', label: 'input()', file: 'src/flow.ts', line: 1 },
          { id: 'display', label: 'display(y)', file: 'src/flow.ts', line: 4 }
        ]}
        onTrace={onTrace}
        onOpenCode={onOpenCode}
      />
    )

    fireEvent.change(screen.getByLabelText('Nguồn (source)'), { target: { value: 'input' } })
    fireEvent.change(screen.getByLabelText('Đích (sink)'), { target: { value: 'display' } })
    fireEvent.click(screen.getByRole('button', { name: 'Truy vết dòng dữ liệu' }))

    await waitFor(() => {
      expect(onTrace).toHaveBeenCalledWith({ sources: ['input'], sinks: ['display'] })
    })

    expect(screen.getByText(/FOUND · Có đường truyền dữ liệu/)).toBeInTheDocument()
    expect(screen.getByText('path-orig-1')).toBeInTheDocument()
    expect(screen.getByText('path-orig-2')).toBeInTheDocument()
    expect(screen.getByText('obj.a')).toBeInTheDocument()
    expect(screen.getByText('Ngoài mô hình')).toBeInTheDocument()
    expect(screen.getByText('Khoảng mù (1)')).toBeInTheDocument()
    expect(screen.getByText('Lời gọi hàm ngoài mô hình tĩnh')).toBeInTheDocument()

    // Bấm vào vị trí bước -> mở mã tại dòng tương ứng
    fireEvent.click(screen.getAllByRole('button', { name: 'src/flow.ts:1' })[0])
    expect(onOpenCode).toHaveBeenCalledWith('src/flow.ts', 1, undefined)
  })

  it('cắt lát mã theo hướng backward/forward/both và đồng bộ bật/tắt decoration qua onSliceChange', async () => {
    const onSlice = vi.fn(async (payload: { direction: TaintSliceResult['direction'] }) =>
      sampleSlice(payload.direction)
    )
    const onSliceChange = vi.fn()

    render(
      <TaintSlicePanel
        projectId="p1"
        initialAnchor={{ file: 'src/flow.ts', line: 4, bindingName: 'y' }}
        onSlice={onSlice}
        onSliceChange={onSliceChange}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Lần ngược' }))
    fireEvent.click(screen.getByRole('button', { name: 'Cắt lát mã' }))

    await waitFor(() => {
      expect(onSlice).toHaveBeenCalledWith({
        file: 'src/flow.ts',
        line: 4,
        direction: 'backward',
        anchor_binding: 'y'
      })
    })

    expect(await screen.findByText('Trong slice: 3 dòng')).toBeInTheDocument()
    expect(screen.getByText('Làm mờ ngoài slice: 1 dòng')).toBeInTheDocument()
    expect(screen.getByText('L3: ok [false]')).toBeInTheDocument()
    await waitFor(() => {
      expect(onSliceChange).toHaveBeenLastCalledWith(
        expect.objectContaining({ direction: 'backward', included_lines: [1, 2, 4] }),
        true
      )
    })

    // Đổi hướng sang Lần xuôi -> tự cập nhật lát cắt theo hướng mới
    fireEvent.click(screen.getByRole('button', { name: 'Lần xuôi' }))
    await waitFor(() => {
      expect(onSlice).toHaveBeenLastCalledWith(expect.objectContaining({ direction: 'forward' }))
    })

    // Tắt tô lát cắt trong editor
    fireEvent.click(screen.getByRole('button', { name: 'Đang tô lát cắt' }))
    await waitFor(() => {
      expect(onSliceChange).toHaveBeenLastCalledWith(expect.anything(), false)
    })
  })

  it('bật What-if sanitizer gắn nhãn giả định tạm và trả nguyên ID gốc khi tắt', async () => {
    const baseline = sampleTrace()
    const simulated: TaintSimulationResult = {
      simulated: true,
      baseline_verdict: 'FOUND',
      simulated_verdict: 'NO_FLOW',
      applied_rules: [
        { id: 'whatif-1-clean', function_name: 'clean', signature: 'clean(x)', enabled: true }
      ],
      baseline_path_ids: ['path-orig-1', 'path-orig-2'],
      remaining_paths: [],
      eliminated_path_ids: ['path-orig-1', 'path-orig-2'],
      gaps: [],
      disclaimer: WHAT_IF_DISCLAIMER_TEXT
    }
    const onSimulate = vi.fn(async () => simulated)
    const onPathsChange = vi.fn()

    const { container } = render(
      <TaintSlicePanel
        projectId="p1"
        initialSource="input"
        initialSink="display"
        initialTraceResult={baseline}
        onSimulate={onSimulate}
        onPathsChange={onPathsChange}
      />
    )

    // Nhãn bắt buộc luôn hiển thị rõ ràng
    expect(screen.getByText(WHAT_IF_DISCLAIMER_TEXT)).toBeInTheDocument()
    expect([...container.querySelectorAll('[data-path-id]')].map((el) => el.getAttribute('data-path-id'))).toEqual([
      'path-orig-1',
      'path-orig-2'
    ])

    // Thêm luật sanitizer giả định và bật What-if
    fireEvent.change(screen.getByLabelText('Tên hàm sanitizer giả định'), { target: { value: 'clean' } })
    fireEvent.change(screen.getByLabelText('Chữ ký hàm sanitizer'), { target: { value: 'clean(x)' } })
    fireEvent.change(screen.getByLabelText('Thuộc tính được làm sạch'), { target: { value: 'obj.a' } })
    fireEvent.click(screen.getByRole('button', { name: 'Thêm luật giả định' }))

    fireEvent.click(screen.getByRole('switch', { name: 'Bật tắt mô phỏng What-if sanitizer' }))

    await waitFor(() => {
      expect(onSimulate).toHaveBeenCalledWith({
        sources: ['input'],
        sinks: ['display'],
        rules: [
          expect.objectContaining({
            function_name: 'clean',
            signature: 'clean(x)',
            clears_property_paths: ['obj.a'],
            enabled: true
          })
        ]
      })
    })

    expect(screen.getByText(/NO_FLOW · Không thấy đường trong phạm vi/)).toBeInTheDocument()
    expect(screen.getByText(/Đã loại: 2 \(path-orig-1, path-orig-2\)/)).toBeInTheDocument()
    expect(container.querySelectorAll('[data-path-id]')).toHaveLength(0)

    // Tắt What-if -> trả nguyên verdict và đúng các ID gốc ban đầu
    fireEvent.click(screen.getByRole('switch', { name: 'Bật tắt mô phỏng What-if sanitizer' }))

    expect(screen.getByText(/FOUND · Có đường truyền dữ liệu/)).toBeInTheDocument()
    expect([...container.querySelectorAll('[data-path-id]')].map((el) => el.getAttribute('data-path-id'))).toEqual([
      'path-orig-1',
      'path-orig-2'
    ])
    expect(onPathsChange).toHaveBeenLastCalledWith(baseline.paths, false)
  })

  it('không nuốt lỗi khi truy vết, cắt lát hoặc mô phỏng thất bại và dọn khi đổi projectId', async () => {
    const onTrace = vi.fn(async () => {
      throw new Error('Nguồn bị loại khỏi ngữ cảnh AI')
    })
    const onSlice = vi.fn(async () => {
      throw new Error('Không phân tích được CFG')
    })
    const onSliceChange = vi.fn()

    const { rerender } = render(
      <TaintSlicePanel
        projectId="p1"
        initialSource=".env"
        initialSink="display"
        initialAnchor={{ file: '.env', line: 1 }}
        onTrace={onTrace}
        onSlice={onSlice}
        onSliceChange={onSliceChange}
      />
    )

    fireEvent.click(screen.getByRole('button', { name: 'Truy vết dòng dữ liệu' }))
    expect(await screen.findByText('Nguồn bị loại khỏi ngữ cảnh AI')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Cắt lát mã' }))
    expect(await screen.findByText('Không phân tích được CFG')).toBeInTheDocument()

    rerender(
      <TaintSlicePanel
        projectId="p2"
        initialSource="input"
        initialSink="display"
        onTrace={onTrace}
        onSlice={onSlice}
        onSliceChange={onSliceChange}
      />
    )
    expect(onSliceChange).toHaveBeenLastCalledWith(null, false)
    expect(screen.queryByText('Nguồn bị loại khỏi ngữ cảnh AI')).not.toBeInTheDocument()
  })
})
