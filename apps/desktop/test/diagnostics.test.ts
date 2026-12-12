// W4.3: chẩn đoán khởi động/crash/bộ nhớ + preflight cập nhật (logic thuần, đồng hồ tiêm).
import { describe, expect, it } from 'vitest'
import { StartupTiming } from '../src/main/app/diagnostics/startup-timing'
import { RendererCrashLoop } from '../src/main/app/diagnostics/renderer-crash-loop'
import { MemorySampler } from '../src/main/app/diagnostics/memory-sampler'
import { MIN_FREE_BYTES_FOR_UPDATE, checkUpdatePreflight } from '../src/main/app/diagnostics/update-preflight'
import { collectCrashDiagnostics, formatCrashDiagnostics } from '../src/main/app/diagnostics/crash-diagnostics'

describe('startup-timing', () => {
  it('mốc đầu thắng và summary tính tương đối', () => {
    let t = 1000
    const timing = new StartupTiming(() => t)
    timing.mark('process-start')
    t = 1400
    timing.mark('ready')
    timing.mark('ready') // lần hai bị bỏ qua
    t = 1900
    timing.mark('window-loaded')
    expect(timing.span('ready', 'window-loaded')).toBe(500)
    expect(timing.span('missing', 'ready')).toBeNull()
    expect(timing.summary().marks).toEqual({ 'process-start': 0, ready: 400, 'window-loaded': 900 })
  })
})

describe('renderer-crash-loop', () => {
  it('đạt ngưỡng trong cửa sổ, hết cửa sổ thì đếm lại', () => {
    let t = 0
    const loop = new RendererCrashLoop({ now: () => t, windowMs: 60_000, threshold: 3 })
    expect(loop.record()).toBe(false)
    t = 10_000
    expect(loop.record()).toBe(false)
    t = 20_000
    expect(loop.record()).toBe(true)
    expect(loop.count).toBe(3)
    t = 90_000 // cả ba lần cũ đều đã ra ngoài cửa sổ 60s
    expect(loop.record()).toBe(false)
    expect(loop.count).toBe(1)
    loop.reset()
    expect(loop.count).toBe(0)
  })
})

describe('memory-sampler', () => {
  it('lấy mẫu, giữ nhẫn có giới hạn và nhớ đỉnh RSS', () => {
    const fake = [
      { rss: 100 * 1024 * 1024, heapUsed: 50 * 1024 * 1024 },
      { rss: 300 * 1024 * 1024, heapUsed: 80 * 1024 * 1024 },
      { rss: 200 * 1024 * 1024, heapUsed: 60 * 1024 * 1024 }
    ]
    let i = 0
    const sampler = new MemorySampler({ sample: () => fake[Math.min(i++, fake.length - 1)]!, maxSamples: 2, now: () => i })
    sampler.take()
    sampler.take()
    sampler.take()
    expect(sampler.history).toHaveLength(2)
    expect(sampler.peakRssMb()).toBe(300)
    expect(sampler.history[0]?.rssMb).toBe(300)
  })
})

describe('update-preflight', () => {
  it('đủ chỗ với kích thước đã biết (cần 1,3×), thiếu thì chặn kèm lý do', () => {
    const size = 100 * 1024 * 1024
    expect(checkUpdatePreflight({ freeBytes: 200 * 1024 * 1024, updateSizeBytes: size }).ok).toBe(true)
    const blocked = checkUpdatePreflight({ freeBytes: 110 * 1024 * 1024, updateSizeBytes: size })
    expect(blocked.ok).toBe(false)
    expect(blocked.reason).toContain('MB')
  })

  it('chưa biết kích thước dùng mức tối thiểu; không đo được thì không chặn', () => {
    expect(checkUpdatePreflight({ freeBytes: MIN_FREE_BYTES_FOR_UPDATE }).ok).toBe(true)
    expect(checkUpdatePreflight({ freeBytes: MIN_FREE_BYTES_FOR_UPDATE - 1 }).ok).toBe(false)
    expect(checkUpdatePreflight({ freeBytes: null }).ok).toBe(true)
    expect(checkUpdatePreflight({ freeBytes: undefined }).requiredBytes).toBe(MIN_FREE_BYTES_FOR_UPDATE)
  })
})

describe('crash-diagnostics', () => {
  it('gói chẩn đoán không chứa dữ liệu dự án và format được thành JSON', () => {
    const timing = new StartupTiming(() => 0)
    timing.mark('process-start')
    const d = collectCrashDiagnostics({
      appVersion: '0.4.0',
      platform: 'darwin',
      arch: 'arm64',
      startup: timing,
      peakRssMb: 512,
      rendererCrashesLastMinute: 3,
      memory: { rss: 200 * 1024 * 1024, heapUsed: 100 * 1024 * 1024 },
      uptimeS: 42
    })
    expect(d.memoryMb).toEqual({ rss: 200, heapUsed: 100 })
    expect(d.peakRssMb).toBe(512)
    expect(d.startup?.marks['process-start']).toBe(0)
    expect(JSON.parse(formatCrashDiagnostics(d)).appVersion).toBe('0.4.0')
  })
})
