import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { expect, it, vi } from 'vitest'
import { startEngine, type EngineCommand } from '../src/main/platform/engine/launcher'
import { runSmoke, runWithSmokeCleanup } from '../src/main/app/smoke'

const tmp = () => mkdtempSync(join(tmpdir(), 'ng-'))
const fakeCmd: EngineCommand = {
  command: process.execPath,
  args: [fileURLToPath(new URL('./fixtures/fake-engine.mjs', import.meta.url))]
}

it('returns SMOKE OK with node count', async () => {
  const h = await startEngine(fakeCmd, { dataDir: tmp(), env: { ...process.env, FAKE_MODE: 'ok' } })
  try {
    expect(await runSmoke(h)).toBe('SMOKE OK nodes=2')
  } finally {
    await h.stop()
  }
})

it('throws when selftest not ok', async () => {
  const h = await startEngine(fakeCmd, { dataDir: tmp(), env: { ...process.env, FAKE_MODE: 'ok', FAKE_SELFTEST: 'fail' } })
  try {
    await expect(runSmoke(h)).rejects.toThrow('selftest failed')
  } finally {
    await h.stop()
  }
})

it('runWithSmokeCleanup bảo toàn lỗi gốc khi dọn thư mục tạm gặp EPERM trên Windows', async () => {
  const order: string[] = []
  const onCleanupError = vi.fn()
  await expect(runWithSmokeCleanup(
    async () => { order.push('action'); throw new Error('workspace fixture path is not long enough') },
    async () => { order.push('cleanup') },
    () => { order.push('remove'); throw Object.assign(new Error('EPERM, Permission denied'), { code: 'EPERM' }) },
    onCleanupError
  )).rejects.toThrow('workspace fixture path is not long enough')
  expect(order).toEqual(['action', 'cleanup', 'remove'])
  expect(onCleanupError).toHaveBeenCalledOnce()
})

it('runWithSmokeCleanup vẫn báo lỗi dọn thư mục khi kịch bản smoke thành công', async () => {
  const order: string[] = []
  await expect(runWithSmokeCleanup(
    async () => { order.push('action'); return 'SMOKE OK' },
    async () => { order.push('cleanup') },
    () => { order.push('remove'); throw new Error('EPERM cleanup') },
    vi.fn()
  )).rejects.toThrow('EPERM cleanup')
  expect(order).toEqual(['action', 'cleanup', 'remove'])
})
