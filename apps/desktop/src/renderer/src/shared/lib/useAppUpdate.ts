import { useEffect, useState } from 'react'
import type { UpdateState } from '@nexgraph/contracts/update-types'

/**
 * Hook đọc và theo dõi trạng thái cập nhật ứng dụng từ tiến trình Main (`update:state-changed`).
 * Dùng chung giữa `UpdateBanner` và mục `Cài đặt → Giới thiệu` để hai nơi luôn đồng bộ tức thì.
 */
export function useAppUpdate(): UpdateState | null {
  const [state, setState] = useState<UpdateState | null>(null)

  useEffect(() => {
    const api = window.nexgraph?.update
    if (!api) return
    let alive = true
    const off = api.onState((next) => {
      if (alive) setState(next)
    })
    void api.getState().then((initial) => {
      if (alive) setState((prev) => prev ?? initial)
    }).catch(() => {})
    return () => {
      alive = false
      off()
    }
  }, [])

  return state
}

/** Định dạng kích thước bộ cài dễ đọc (vd `850 MB`, `1,05 GB`). */
export function formatUpdateBytes(bytes?: number): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return ''
  const mb = bytes / (1024 * 1024)
  if (mb >= 1024) return `${(mb / 1024).toFixed(2)} GB`
  if (mb >= 100) return `${Math.round(mb)} MB`
  return `${mb.toFixed(1)} MB`
}

/** Định dạng tốc độ tải xuống (vd `18.4 MB/s`, `640 KB/s`). */
export function formatUpdateSpeed(bps?: number): string {
  if (!bps || !Number.isFinite(bps) || bps <= 0) return ''
  const mbps = bps / (1024 * 1024)
  if (mbps >= 1) return `${mbps.toFixed(1)} MB/s`
  return `${Math.max(1, Math.round(bps / 1024))} KB/s`
}
