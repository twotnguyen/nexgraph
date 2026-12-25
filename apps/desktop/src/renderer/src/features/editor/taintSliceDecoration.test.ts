// @vitest-environment jsdom
import type { TaintSliceResult } from '@nexgraph/contracts/m3-analysis'
import { describe, expect, it, vi } from 'vitest'
import {
  buildTaintSliceDecorations,
  computeTaintSliceLinePlan,
  createTaintSliceDecorator,
  groupContiguousLines,
  TAINT_SLICE_STYLE_ID,
  type TaintModelDeltaDecoration,
  type TaintSliceEditorLike
} from './taintSliceDecoration'

const sampleSlice = (over: Partial<TaintSliceResult> = {}): TaintSliceResult => ({
  anchor: {
    file: 'src/flow.ts',
    line: 4,
    col: 2,
    binding_name: 'y',
    scope_id: 'fn:handle'
  },
  direction: 'backward',
  included_lines: [1, 2, 4],
  excluded_lines: [3, 5, 6],
  definitions: [
    { order: 0, kind: 'source', file: 'src/flow.ts', line: 1, binding_name: 'x', in_model: true },
    { order: 1, kind: 'assign', file: 'src/flow.ts', line: 2, binding_name: 'y', in_model: true }
  ],
  usages: [
    { order: 2, kind: 'sink', file: 'src/flow.ts', line: 4, binding_name: 'y', in_model: true }
  ],
  control_conditions: [
    { line: 3, condition: 'ok', branch: 'true' }
  ],
  partial_cfg: false,
  missing_reason: null,
  ...over
})

describe('taintSliceDecoration', () => {
  it('tính đúng dải dòng trong slice và làm mờ dòng ngoài slice, gom đoạn liên tiếp', () => {
    const plan = computeTaintSliceLinePlan({
      slice: sampleSlice(),
      currentFile: './src\\flow.ts',
      totalLines: 6,
      enabled: true
    })

    expect(plan.active).toBe(true)
    expect(plan.file).toBe('src/flow.ts')
    expect(plan.includedLines).toEqual([1, 2, 4])
    expect(plan.dimmedLines).toEqual([3, 5, 6])
    expect(plan.anchorLine).toBe(4)
    expect(plan.conditionLines).toEqual([3])
    expect(groupContiguousLines(plan.includedLines)).toEqual([
      { startLine: 1, endLine: 2 },
      { startLine: 4, endLine: 4 }
    ])
    expect(groupContiguousLines(plan.dimmedLines)).toEqual([
      { startLine: 3, endLine: 3 },
      { startLine: 5, endLine: 6 }
    ])

    const decs = buildTaintSliceDecorations(plan, sampleSlice())
    const dimmed = decs.filter((d) => d.options.className === 'taint-slice-dimmed')
    const included = decs.filter((d) => d.options.className === 'taint-slice-included')
    const conditions = decs.filter((d) => d.options.className === 'taint-slice-condition')
    const anchors = decs.filter((d) => d.options.className === 'taint-slice-anchor')

    expect(dimmed).toHaveLength(2)
    expect(dimmed[0].options.inlineClassName).toBe('taint-slice-dimmed-inline')
    expect(included).toHaveLength(2)
    expect(conditions).toHaveLength(1)
    expect(conditions[0].options.hoverMessage).toEqual({ value: 'Điều kiện nhánh: ok [true]' })
    expect(anchors).toHaveLength(1)
    expect(anchors[0].range.startLineNumber).toBe(4)
  })

  it('tự suy phần bù cần làm mờ khi excluded_lines rỗng và không làm mờ toàn tệp khi slice rỗng', () => {
    const inferred = computeTaintSliceLinePlan({
      slice: sampleSlice({ excluded_lines: [] }),
      currentFile: 'src/flow.ts',
      totalLines: 6,
      enabled: true
    })
    expect(inferred.dimmedLines).toEqual([3, 5, 6])

    const emptyPartial = computeTaintSliceLinePlan({
      slice: sampleSlice({
        included_lines: [],
        excluded_lines: [],
        control_conditions: [],
        partial_cfg: true,
        missing_reason: 'missing_cfg'
      }),
      currentFile: 'src/flow.ts',
      totalLines: 6,
      enabled: true
    })
    expect(emptyPartial.active).toBe(false)
    expect(emptyPartial.dimmedLines).toEqual([])
  })

  it('dọn sạch hoàn toàn decoration khi đổi tệp hoặc tắt slice, kể cả qua onDidChangeModel', () => {
    const set = vi.fn<(decs: TaintModelDeltaDecoration[]) => string[]>(() => ['d1'])
    const clear = vi.fn()
    let modelChangeListener: (() => void) | undefined
    const modelSubDispose = vi.fn()

    const editor: TaintSliceEditorLike = {
      createDecorationsCollection: () => ({ set, clear }),
      getModel: () => ({ getLineCount: () => 8 }),
      onDidChangeModel: (listener) => {
        modelChangeListener = listener
        return { dispose: modelSubDispose }
      }
    }

    const decorator = createTaintSliceDecorator(editor)
    const slice = sampleSlice()

    // Bật slice trên đúng tệp -> gắn decoration + chèn style
    const activePlan = decorator.apply({ file: 'src/flow.ts', slice, enabled: true })
    expect(activePlan.active).toBe(true)
    expect(set).toHaveBeenCalledTimes(1)
    expect(document.getElementById(TAINT_SLICE_STYLE_ID)).not.toBeNull()
    expect(decorator.getState().enabled).toBe(true)

    // Đổi sang tệp khác -> phải dọn sạch hoàn toàn
    const switchedPlan = decorator.apply({ file: 'src/other.ts', slice, enabled: true })
    expect(switchedPlan.active).toBe(false)
    expect(clear).toHaveBeenCalledTimes(1)
    expect(decorator.getState().enabled).toBe(false)
    expect(decorator.getState().activeFile).toBeNull()

    // Bật lại rồi tắt slice -> phải dọn sạch hoàn toàn
    decorator.apply({ file: 'src/flow.ts', slice, enabled: true })
    const disabledPlan = decorator.apply({ file: 'src/flow.ts', slice, enabled: false })
    expect(disabledPlan.active).toBe(false)
    expect(clear).toHaveBeenCalledTimes(2)
    expect(decorator.getState().enabled).toBe(false)

    // Bật lại rồi sự kiện đổi model Monaco kích hoạt -> tự dọn sạch
    decorator.apply({ file: 'src/flow.ts', slice, enabled: true })
    expect(decorator.getState().enabled).toBe(true)
    modelChangeListener?.()
    expect(clear).toHaveBeenCalledTimes(3)
    expect(decorator.getState().enabled).toBe(false)

    decorator.dispose()
    expect(modelSubDispose).toHaveBeenCalledTimes(1)
  })

  it('hỗ trợ fallback deltaDecorations khi editor không có createDecorationsCollection', () => {
    const calls: Array<{ oldIds: string[]; nextLen: number }> = []
    const deltaDecorations = vi.fn((oldIds: string[], next: TaintModelDeltaDecoration[]) => {
      calls.push({ oldIds, nextLen: next.length })
      return next.length > 0 ? ['id-1', 'id-2'] : []
    })

    const decorator = createTaintSliceDecorator({ deltaDecorations })
    decorator.apply({ file: 'src/flow.ts', totalLines: 6, slice: sampleSlice(), enabled: true })
    expect(calls[0]).toEqual({ oldIds: [], nextLen: 6 })

    decorator.clear()
    expect(calls[1]).toEqual({ oldIds: ['id-1', 'id-2'], nextLen: 0 })

    decorator.dispose()
  })
})
