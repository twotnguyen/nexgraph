import { statfsSync } from 'node:fs'

/** Dung lượng trống tối thiểu mặc định để bắt đầu tải bộ cài mới khi chưa biết kích thước (W4.3). */
export const MIN_FREE_BYTES_FOR_UPDATE = 600 * 1024 * 1024

/** Byte trống tại một đường dẫn; null khi hệ thống không đo được (kiểm tra sẽ không chặn theo hướng fail-open). */
export function freeBytesAt(path: string): number | null {
  try {
    const s = statfsSync(path)
    return s.bavail * s.bsize
  } catch {
    return null
  }
}

export interface UpdatePreflightResult {
  ok: boolean
  freeBytes: number | null
  requiredBytes: number
  reason: string | null
}

const toMb = (bytes: number): number => Math.ceil(bytes / 1024 / 1024)

/**
 * Kiểm tra dung lượng trống trước khi tải/cài bản cập nhật: cần khoảng 1,3× kích thước bộ cài
 * (tải xuống + chỗ giải nén/cài), hoặc mức tối thiểu mặc định khi chưa biết kích thước.
 * Không đo được dung lượng trống thì không chặn (tránh báo lỗi oan khi API hệ thống thiếu).
 */
export function checkUpdatePreflight(input: {
  freeBytes: number | null | undefined
  updateSizeBytes?: number | null
}): UpdatePreflightResult {
  const requiredBytes = input.updateSizeBytes && input.updateSizeBytes > 0
    ? Math.ceil(input.updateSizeBytes * 1.3)
    : MIN_FREE_BYTES_FOR_UPDATE
  const freeBytes = input.freeBytes ?? null
  if (freeBytes === null || freeBytes >= requiredBytes) {
    return { ok: true, freeBytes, requiredBytes, reason: null }
  }
  return {
    ok: false,
    freeBytes,
    requiredBytes,
    reason: `Không đủ dung lượng trống để cập nhật (cần khoảng ${toMb(requiredBytes)} MB trống, hiện còn ${toMb(freeBytes)} MB). Hãy giải phóng dung lượng rồi thử lại.`
  }
}
