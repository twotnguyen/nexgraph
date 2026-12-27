import { statfsSync } from 'node:fs'

/**
 * Dung lượng trống tối thiểu mặc định khi chưa biết kích thước bộ cài mới (~1,2 GiB).
 * Phản ánh kích thước thực tế bộ cài sau H1 (~850–875 MiB + hệ số giải nén/cài đè 1,3×).
 */
export const MIN_FREE_BYTES_FOR_UPDATE = 1200 * 1024 * 1024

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
  locale?: 'vi' | 'en'
}): UpdatePreflightResult {
  const requiredBytes = input.updateSizeBytes && input.updateSizeBytes > 0
    ? Math.ceil(input.updateSizeBytes * 1.3)
    : MIN_FREE_BYTES_FOR_UPDATE
  const freeBytes = input.freeBytes ?? null
  if (freeBytes === null || freeBytes >= requiredBytes) {
    return { ok: true, freeBytes, requiredBytes, reason: null }
  }
  const need = toMb(requiredBytes)
  const avail = toMb(freeBytes)
  const reason = input.locale === 'en'
    ? `Not enough free disk space to update (requires ~${need} MB free, currently ${avail} MB available). Free up disk space and try again.`
    : `Không đủ dung lượng trống để cập nhật (cần khoảng ${need} MB trống, hiện còn ${avail} MB). Hãy giải phóng dung lượng rồi thử lại.`
  return {
    ok: false,
    freeBytes,
    requiredBytes,
    reason
  }
}
