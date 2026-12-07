import { getHealth, getSelftest } from '../platform/engine/client'
import type { EngineHandle } from '../platform/engine/launcher'

/** Kiểm tra nhanh bản đóng gói: engine trả health ok và selftest chạy được bộ trích xuất đa ngôn ngữ. */
export async function runSmoke(h: Pick<EngineHandle, 'baseUrl' | 'token'>): Promise<string> {
  const health = await getHealth(h)
  if (health.status !== 'ok') throw new Error('health failed')
  const self = await getSelftest(h)
  if (!self.ok) throw new Error('selftest failed')
  return `SMOKE OK nodes=${self.nodes}`
}

/**
 * Chạy kịch bản smoke rồi luôn dọn tài nguyên và thư mục tạm.
 * Nếu bản thân kịch bản đã ném lỗi thì lỗi dọn thư mục (vd EPERM trên Windows) không được nuốt lỗi gốc.
 */
export async function runWithSmokeCleanup<T>(
  action: () => Promise<T>,
  cleanup: () => Promise<void>,
  removeRoot: () => void,
  onCleanupError: (error: unknown) => void = (error) => console.error('SMOKE cleanup error:', error)
): Promise<T> {
  let result!: T
  let primaryError: unknown
  let hasPrimaryError = false
  try {
    result = await action()
  } catch (error) {
    primaryError = error
    hasPrimaryError = true
  }
  let cleanupError: unknown
  let hasCleanupError = false
  try {
    await cleanup()
  } catch (error) {
    if (hasPrimaryError) onCleanupError(error)
    else {
      cleanupError = error
      hasCleanupError = true
    }
  }
  try {
    removeRoot()
  } catch (error) {
    if (hasPrimaryError || hasCleanupError) onCleanupError(error)
    else {
      cleanupError = error
      hasCleanupError = true
    }
  }
  if (hasPrimaryError) throw primaryError
  if (hasCleanupError) throw cleanupError
  return result
}
