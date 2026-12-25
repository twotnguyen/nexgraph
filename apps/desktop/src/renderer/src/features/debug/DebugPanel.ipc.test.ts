// @vitest-environment node
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp' },
  dialog: { showOpenDialog: vi.fn(), showSaveDialog: vi.fn() }
}))

import { createRuntimeTraceAndTracebackService } from '../../../../main/features/debug/ipc'
import { EngineApiError } from '../../../../main/platform/engine/api'

afterEach(() => {
  vi.unstubAllGlobals()
})

describe('debug/ipc TimeoutError handling', () => {
  it('chuyển DOMException TimeoutError của AbortSignal.timeout sang EngineApiError 504 engine_timeout', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError')
    }))

    const service = createRuntimeTraceAndTracebackService({
      handle: () => ({ baseUrl: 'http://127.0.0.1:1', token: 't', pid: 1, port: 1 } as never),
      rootOf: async () => process.cwd(),
      getWindow: () => null
    })

    await expect(service.listRuntimeTraceRuns('p1')).rejects.toSatisfy((err: unknown) => {
      return err instanceof EngineApiError && err.status === 504 && err.code === 'engine_timeout'
    })
  })

  it('vẫn giữ chuyển AbortError sang EngineApiError 504 engine_timeout', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => {
      throw new DOMException('Aborted', 'AbortError')
    }))

    const service = createRuntimeTraceAndTracebackService({
      handle: () => ({ baseUrl: 'http://127.0.0.1:1', token: 't', pid: 1, port: 1 } as never),
      rootOf: async () => process.cwd(),
      getWindow: () => null
    })

    await expect(service.getRuntimeStaticDiff('p1')).rejects.toSatisfy((err: unknown) => {
      return err instanceof EngineApiError && err.status === 504 && err.code === 'engine_timeout'
    })
  })
})
