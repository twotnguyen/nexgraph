// @vitest-environment jsdom
import { act, renderHook, waitFor } from '@testing-library/react'
import { beforeEach, expect, it, vi } from 'vitest'
import type { DebugEvent } from '@nexgraph/contracts/api'
import {
  addWatch,
  buildDebugSnapshot,
  clearAllBreakpoints,
  debugStep,
  prepareDebugSnapshotForNex,
  selectFrame,
  setBreakpoint,
  setDebugProject,
  startDebugging,
  toggleBreakpoint,
  toggleSharedVariable,
  useDebugState
} from './debugState'

beforeEach(() => { localStorage.clear(); setDebugProject('test') })

it('lưu điểm dừng theo dự án và khôi phục đủ thuộc tính', () => {
  const { result } = renderHook(() => useDebugState())
  act(() => {
    setDebugProject('first')
    toggleBreakpoint('src/a.py', 5)
    setBreakpoint('src/a.py', 5, { enabled: false, condition: 'n == 2', hitCondition: '3', logMessage: 'n={n}' })
    toggleBreakpoint('src/a.py', 2)
  })
  expect(result.current.breakpoints['src/a.py']).toEqual([
    { line: 2, enabled: true },
    { line: 5, enabled: false, condition: 'n == 2', hitCondition: '3', logMessage: 'n={n}' }
  ])
  act(() => setDebugProject('second'))
  expect(result.current.breakpoints).toEqual({})
  act(() => setDebugProject('first'))
  expect(result.current.breakpoints['src/a.py'][1]).toMatchObject({ enabled: false, condition: 'n == 2', hitCondition: '3', logMessage: 'n={n}' })
  act(() => clearAllBreakpoints())
  act(() => { setDebugProject('second'); setDebugProject('first') })
  expect(result.current.breakpoints).toEqual({})
})

it('bỏ qua dữ liệu lưu không hợp lệ thay vì hỏng bảng gỡ lỗi', () => {
  localStorage.setItem('nexgraph.debug.breakpoints.bad', '{invalid')
  const { result } = renderHook(() => useDebugState())
  act(() => setDebugProject('bad'))
  expect(result.current.breakpoints).toEqual({})
})

it('tính lại biểu thức theo dõi trong frame mới mỗi lần dừng', async () => {
  let sendEvent: (event: DebugEvent) => void = () => {}
  let frame = 1
  let finishStart: () => void = () => {}
  const start = new Promise<void>((resolve) => { finishStart = resolve })
  const setBreakpoints = vi.fn(async () => {})
  const evaluate = vi.fn(async (_expression: string, frameId: number, context: string) => ({ result: `${frameId * 10}`, variablesReference: 0, context }))
  vi.stubGlobal('nexgraph', { debug: {
    onEvent: (handler: (event: DebugEvent) => void) => { sendEvent = handler; return () => {} },
    start: () => start,
    setBreakpoints,
    stackTrace: async () => [{ id: frame, name: 'main', file: 'a.py', line: 4, column: 1 }],
    scopes: async () => [],
    evaluate
  } })
  const { result } = renderHook(() => useDebugState())
  try {
    act(() => addWatch('total * 10'))
    await act(async () => {
      const running = startDebugging('test', 'python', 'a.py')
      toggleBreakpoint('a.py', 7)
      finishStart()
      await running
    })
    expect(setBreakpoints).toHaveBeenLastCalledWith('a.py', [{ line: 7, enabled: true }])
    act(() => sendEvent({ type: 'state', state: 'stopped', threadId: 1 }))
    await waitFor(() => expect(result.current.watches[0].value).toBe('10'))
    expect(evaluate).toHaveBeenCalledWith('total * 10', 1, 'watch')
    frame = 2
    act(() => { sendEvent({ type: 'state', state: 'running' }); sendEvent({ type: 'state', state: 'stopped', threadId: 1 }) })
    await waitFor(() => expect(result.current.watches[0].value).toBe('20'))
    expect(evaluate).toHaveBeenCalledWith('total * 10', 2, 'watch')
    act(() => sendEvent({ type: 'state', state: 'terminated' }))
  } finally { vi.unstubAllGlobals() }
})

it('test_frame_rejects_late_variables: từ chối phản hồi trễ từ F1 sau khi sang F2 và xoá sạch sau continue với 0 evaluate', async () => {
  let sendEvent: (event: DebugEvent) => void = () => {}
  let resolveF1Vars: (vars: { name: string; value: string; type: string; variablesReference: number }[]) => void = () => {}
  let resolveSecondStopScopes: (scopes: { name: string; variablesReference: number; expensive: boolean }[]) => void = () => {}
  const evaluate = vi.fn(async () => ({ result: 'should-not-run', variablesReference: 0 }))
  const step = vi.fn(async () => {})
  let stopCount = 0

  vi.stubGlobal('nexgraph', {
    debug: {
      onEvent: (handler: (event: DebugEvent) => void) => { sendEvent = handler; return () => {} },
      start: async () => {},
      setBreakpoints: async () => {},
      step,
      stackTrace: async () => [
        { id: 1, name: 'f1', file: 'src/app.py', line: 10, column: 1 },
        { id: 2, name: 'f2', file: 'src/app.py', line: 20, column: 1 }
      ],
      scopes: async (frameId: number) => {
        if (stopCount === 1) {
          return [{ name: 'Locals', variablesReference: frameId === 1 ? 101 : 102, expensive: false }]
        }
        return new Promise((resolve) => { resolveSecondStopScopes = resolve })
      },
      variables: async (ref: number) => {
        if (ref === 101) {
          return new Promise((resolve) => { resolveF1Vars = resolve })
        }
        return [{ name: 'count', value: '5', type: 'int', variablesReference: 0 }]
      },
      evaluate
    }
  })

  const { result } = renderHook(() => useDebugState())
  try {
    setDebugProject('late-vars-proj')
    await act(async () => {
      await startDebugging('late-vars-proj', 'python', 'src/app.py')
    })
    stopCount = 1
    act(() => sendEvent({ type: 'state', state: 'stopped', threadId: 1 }))
    await waitFor(() => expect(result.current.frameId).toBe(1))

    // Chuyển ngay sang F2 khi F1 vẫn đang chờ variables(101)
    await act(async () => {
      await selectFrame({ id: 2, name: 'f2', file: 'src/app.py', line: 20, column: 1 })
    })
    expect(result.current.frameId).toBe(2)
    expect(result.current.scopes[0]?.vars.find((v) => v.name === 'count')?.value).toBe('5')

    // Phản hồi trễ của F1 (count=2) về sau F2: tuyệt đối không được ghi đè 5 thành 2
    await act(async () => {
      resolveF1Vars([
        { name: 'count', value: '2', type: 'int', variablesReference: 0 },
        { name: 'privateField', value: 'secret', type: 'str', variablesReference: 0 }
      ])
      await Promise.resolve()
    })
    expect(result.current.frameId).toBe(2)
    expect(result.current.scopes[0]?.vars.find((v) => v.name === 'count')?.value).toBe('5')

    // Chọn count để chia sẻ rồi continue: overlay, scopes và snapshot bị xoá ngay
    act(() => toggleSharedVariable('count'))
    expect(buildDebugSnapshot().variables.map((v) => ({ name: v.name, val: v.value_preview }))).toEqual([
      { name: 'count', val: '5' }
    ])

    // Lần dừng 2 có request treo rồi continue -> phản hồi về sau continue phải bị bỏ qua
    stopCount = 2
    act(() => {
      sendEvent({ type: 'state', state: 'running' })
      sendEvent({ type: 'state', state: 'stopped', threadId: 1 })
    })
    await waitFor(() => expect(result.current.status).toBe('stopped'))
    act(() => debugStep('continue'))
    expect(result.current.status).toBe('running')
    expect(result.current.at).toBeNull()
    expect(result.current.scopes).toEqual([])
    expect(result.current.frameGeneration).toBeNull()

    await act(async () => {
      resolveSecondStopScopes([{ name: 'Locals', variablesReference: 102, expensive: false }])
      await Promise.resolve()
    })
    expect(result.current.scopes).toEqual([])
    expect(buildDebugSnapshot().invalidated).toBe(true)
    expect(prepareDebugSnapshotForNex().ok).toBe(false)
    expect(evaluate).not.toHaveBeenCalled()
  } finally {
    act(() => sendEvent({ type: 'state', state: 'terminated' }))
    vi.unstubAllGlobals()
  }
})

it('che đường dẫn .env, che biến nhạy cảm, ưu tiên local scope và báo lỗi biến thay vì nuốt lỗi', async () => {
  let sendEvent: (event: DebugEvent) => void = () => {}
  const sessionIds: string[] = []
  vi.stubGlobal('nexgraph', {
    debug: {
      onEvent: (handler: (event: DebugEvent) => void) => { sendEvent = handler; return () => {} },
      start: async () => {},
      setBreakpoints: async () => {},
      stackTrace: async () => [
        { id: 1, name: 'loadEnv', file: '.env.local', line: 3, column: 1 },
        { id: 2, name: 'handler', file: 'src/api.py', line: 12, column: 1 }
      ],
      scopes: async () => [
        { name: 'Globals', variablesReference: 201, expensive: false },
        { name: 'Locals', variablesReference: 202, expensive: false }
      ],
      variables: async (ref: number) => {
        if (ref === 201) {
          return [
            { name: 'count', value: '999', type: 'int', variablesReference: 0 },
            { name: 'brokenScope', value: 'x', type: 'str', variablesReference: 0 }
          ]
        }
        return [
          { name: 'count', value: '7', type: 'int', variablesReference: 0 },
          { name: 'apiKey', value: 'sk-1234567890abcdef1234', type: 'str', variablesReference: 0 }
        ]
      }
    }
  })

  const { result } = renderHook(() => useDebugState())
  try {
    setDebugProject('sec-proj-1')
    await act(async () => { await startDebugging('sec-proj-1', 'python', 'src/api.py') })
    act(() => sendEvent({ type: 'state', state: 'stopped', threadId: 1 }))
    await waitFor(() => expect(result.current.scopes.length).toBe(2))
    sessionIds.push(result.current.sessionId ?? '')

    // .env.local trong stack frame bị che thành null
    expect(result.current.frames[0].file).toBeNull()
    expect(result.current.frames[1].file).toBe('src/api.py')

    // Chọn count và apiKey: local count=7 thắng global count=999, apiKey bị redact
    act(() => {
      toggleSharedVariable('count')
      toggleSharedVariable('apiKey')
    })
    const snap = buildDebugSnapshot()
    expect(snap.evaluate_invoked).toBe(0)
    expect(snap.variables).toEqual([
      expect.objectContaining({ name: 'count', scope_kind: 'local', value_preview: '7', redacted: false }),
      expect.objectContaining({ name: 'apiKey', scope_kind: 'local', value_preview: '[REDACTED]', redacted: true })
    ])

    // Kết thúc phiên và khởi chạy lại -> session_id mới không dùng lại ID cũ
    act(() => sendEvent({ type: 'state', state: 'terminated' }))
    await act(async () => { await startDebugging('sec-proj-1', 'python', 'src/api.py') })
    act(() => sendEvent({ type: 'state', state: 'stopped', threadId: 1 }))
    await waitFor(() => expect(result.current.status).toBe('stopped'))
    expect(result.current.sessionId).not.toBe(sessionIds[0])

    // Đổi project -> xoá sạch overlay và hết hiệu lực ngay
    act(() => setDebugProject('sec-proj-2'))
    expect(result.current.scopes).toEqual([])
    expect(result.current.frameGeneration).toBeNull()
  } finally {
    vi.unstubAllGlobals()
  }
})

it('không nuốt lỗi khi adapter từ chối variables', async () => {
  let sendEvent: (event: DebugEvent) => void = () => {}
  vi.stubGlobal('nexgraph', {
    debug: {
      onEvent: (handler: (event: DebugEvent) => void) => { sendEvent = handler; return () => {} },
      start: async () => {},
      setBreakpoints: async () => {},
      stackTrace: async () => [{ id: 1, name: 'main', file: 'a.py', line: 2, column: 1 }],
      scopes: async () => [{ name: 'Locals', variablesReference: 301, expensive: false }],
      variables: async () => { throw new Error('Adapter mất kết nối biến') }
    }
  })
  const { result } = renderHook(() => useDebugState())
  try {
    setDebugProject('err-proj')
    await act(async () => { await startDebugging('err-proj', 'python', 'a.py') })
    act(() => sendEvent({ type: 'state', state: 'stopped', threadId: 1 }))
    await waitFor(() => expect(result.current.variableError).not.toBeNull())
    act(() => sendEvent({ type: 'state', state: 'terminated' }))
  } finally {
    vi.unstubAllGlobals()
  }
})
