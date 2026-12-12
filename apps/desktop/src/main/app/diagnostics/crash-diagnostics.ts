import type { StartupTiming } from './startup-timing'

/** Gói chẩn đoán tối thiểu khi app/cửa sổ chết lặp (W4.3): đủ để truy vết mà không chứa dữ liệu dự án. */
export interface CrashDiagnostics {
  appVersion: string
  platform: string
  arch: string
  electron: string | null
  node: string | null
  uptimeS: number
  memoryMb: { rss: number; heapUsed: number }
  peakRssMb: number
  rendererCrashesLastMinute: number
  startup: { marks: Record<string, number> } | null
}

const toMb = (bytes: number): number => Math.round((bytes / 1024 / 1024) * 10) / 10

export function collectCrashDiagnostics(deps: {
  appVersion: string
  platform?: string
  arch?: string
  startup?: StartupTiming
  peakRssMb?: number
  rendererCrashesLastMinute?: number
  memory?: { rss: number; heapUsed: number }
  uptimeS?: number
}): CrashDiagnostics {
  const mem = deps.memory ?? process.memoryUsage()
  return {
    appVersion: deps.appVersion,
    platform: deps.platform ?? process.platform,
    arch: deps.arch ?? process.arch,
    electron: process.versions.electron ?? null,
    node: process.versions.node ?? null,
    uptimeS: Math.round((deps.uptimeS ?? process.uptime()) * 10) / 10,
    memoryMb: { rss: toMb(mem.rss), heapUsed: toMb(mem.heapUsed) },
    peakRssMb: deps.peakRssMb ?? 0,
    rendererCrashesLastMinute: deps.rendererCrashesLastMinute ?? 0,
    startup: deps.startup ? deps.startup.summary() : null
  }
}

export const formatCrashDiagnostics = (d: CrashDiagnostics): string => JSON.stringify(d, null, 2)
