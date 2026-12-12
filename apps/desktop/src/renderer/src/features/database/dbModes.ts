import { tr } from '../../i18n/strings'
import type { IconName } from '../../shared/ui/icons'

/**
 * Danh sách góc nhìn (chế độ) của thẻ Cơ sở dữ liệu. Mỗi chế độ mới thêm một mục ở đây, một tệp trong `modes/`
 * và một nhánh trong `DatabaseView`. Thanh chọn (`DbModeBar`) tự ẩn khi chỉ có một chế độ nên giao diện cũ không đổi.
 *
 * Nhãn và gợi ý là hàm để đổi theo ngôn ngữ ngay lúc vẽ (`tr()` đọc ngôn ngữ hiện tại).
 */
export type DbModeId = 'physical'

export type DbModeGroupId = 'structure' | 'behavior' | 'docs'

export interface DbModeDef<T extends string = DbModeId> {
  id: T
  group: DbModeGroupId
  icon: IconName
  label: () => string
  /** Một câu bắt đầu bằng "Dùng khi:" giúp sinh viên chọn đúng sơ đồ; hiện ở tooltip. */
  hint: () => string
}

/** Thứ tự nhóm trên thanh chế độ; nhóm không có chế độ nào thì không hiện. */
export const DB_MODE_GROUPS: readonly { id: DbModeGroupId; label: () => string }[] = [
  { id: 'structure', label: () => tr('Cấu trúc') },
  { id: 'behavior', label: () => tr('Hành vi & mã nguồn') },
  { id: 'docs', label: () => tr('Tài liệu') }
]

export const DB_MODES: readonly DbModeDef[] = [
  {
    id: 'physical',
    group: 'structure',
    icon: 'database',
    label: () => tr('ERD vật lý'),
    hint: () => tr('Dùng khi: xem đúng bảng, cột và khoá ngoại như trong cơ sở dữ liệu thật')
  }
]

/** ERD vật lý là mặc định để không đổi thói quen người dùng cũ. */
export const DEFAULT_DB_MODE: DbModeId = 'physical'

export function modeStorageKey(projectId: string): string {
  return `nexgraph.db.mode:${projectId}`
}

/** Chế độ đã lưu của dự án; giá trị lạ (chế độ bị gỡ hoặc đổi tên) hay storage bị chặn thì dùng `fallback`. */
export function readStoredMode<T extends string>(projectId: string, modes: readonly { id: T }[], fallback: T): T {
  try {
    const raw = localStorage.getItem(modeStorageKey(projectId))
    return modes.find((mode) => mode.id === raw)?.id ?? fallback
  } catch {
    return fallback
  }
}

export function storeMode(projectId: string, mode: string): void {
  try {
    localStorage.setItem(modeStorageKey(projectId), mode)
  } catch {
    /* bỏ qua lỗi storage */
  }
}
