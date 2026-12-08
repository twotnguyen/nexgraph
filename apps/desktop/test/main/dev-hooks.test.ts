import { describe, expect, it } from 'vitest'
import { accountDevHooks, devRendererUrl, nexAuthNoOpenAllowed } from '../../src/main/app/dev-hooks'
import { devHttpAllowed, validateBaseUrl } from '../../src/main/features/agent/accounts'

describe('accountDevHooks', () => {
  it('bản đóng gói luôn không nối hook dev, kể cả khi env bật', () => {
    expect(accountDevHooks(true, { NEXGRAPH_DEV_FAIL_RESTORE_KEY: '1' })).toBeUndefined()
    expect(accountDevHooks(true, { NEXGRAPH_DEV_FAIL_RESTORE_KEY: 'true' })).toBeUndefined()
  })

  it('bản chạy từ mã nguồn chỉ bật hook khi env đúng "1"', () => {
    expect(accountDevHooks(false, { NEXGRAPH_DEV_FAIL_RESTORE_KEY: '1' })).toEqual({ failRestoreKey: true })
    expect(accountDevHooks(false, {})).toBeUndefined()
    expect(accountDevHooks(false, { NEXGRAPH_DEV_FAIL_RESTORE_KEY: '0' })).toBeUndefined()
    expect(accountDevHooks(false, { NEXGRAPH_DEV_FAIL_RESTORE_KEY: 'yes' })).toBeUndefined()
  })
})

describe('khoá cờ QA/dev khi bản đã đóng gói [M-05]', () => {
  it('devRendererUrl bỏ qua ELECTRON_RENDERER_URL khi isPackaged: true', () => {
    expect(devRendererUrl(true, { ELECTRON_RENDERER_URL: 'https://evil.example/' })).toBeUndefined()
    expect(devRendererUrl(false, { ELECTRON_RENDERER_URL: 'http://localhost:5173' })).toBe('http://localhost:5173')
    expect(devRendererUrl(false, {})).toBeUndefined()
  })

  it('nexAuthNoOpenAllowed bỏ qua NEXGRAPH_NEX_AUTH_NO_OPEN khi isPackaged: true', () => {
    expect(nexAuthNoOpenAllowed(true, { NEXGRAPH_NEX_AUTH_NO_OPEN: '1' })).toBe(false)
    expect(nexAuthNoOpenAllowed(true, { NEXGRAPH_NEX_AUTH_NO_OPEN: 'true' })).toBe(false)
    expect(nexAuthNoOpenAllowed(false, { NEXGRAPH_NEX_AUTH_NO_OPEN: '1' })).toBe(true)
    expect(nexAuthNoOpenAllowed(false, {})).toBe(false)
  })

  it('devHttpAllowed tắt ở bản đóng gói thường, nhưng vẫn cho phép trong smoke CI (NEXGRAPH_SMOKE=1) và dev', async () => {
    expect(devHttpAllowed(true, { NEXGRAPH_ALLOW_HTTP_PROVIDER: '1' })).toBe(false)
    expect(devHttpAllowed(true, { NEXGRAPH_ALLOW_HTTP_PROVIDER: '1', NEXGRAPH_SMOKE: '1' })).toBe(true)
    expect(devHttpAllowed(false, { NEXGRAPH_ALLOW_HTTP_PROVIDER: '1' })).toBe(true)
    expect(devHttpAllowed(false, {})).toBe(false)

    const prevAllow = process.env.NEXGRAPH_ALLOW_HTTP_PROVIDER
    const prevSmoke = process.env.NEXGRAPH_SMOKE
    process.env.NEXGRAPH_ALLOW_HTTP_PROVIDER = '1'
    delete process.env.NEXGRAPH_SMOKE
    try {
      await expect(validateBaseUrl('http://127.0.0.1:8080/v1', true)).rejects.toMatchObject({ code: 'bad_param' })
      await expect(validateBaseUrl('http://127.0.0.1:8080/v1', false)).resolves.toBe('http://127.0.0.1:8080')
    } finally {
      if (prevAllow === undefined) delete process.env.NEXGRAPH_ALLOW_HTTP_PROVIDER
      else process.env.NEXGRAPH_ALLOW_HTTP_PROVIDER = prevAllow
      if (prevSmoke === undefined) delete process.env.NEXGRAPH_SMOKE
      else process.env.NEXGRAPH_SMOKE = prevSmoke
    }
  })
})
