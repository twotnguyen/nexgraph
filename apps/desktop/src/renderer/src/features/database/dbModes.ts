import { tr } from '../../i18n/strings'
import type { IconName } from '../../shared/ui/icons'

/**
 * Danh sách góc nhìn (chế độ) của thẻ Cơ sở dữ liệu. Mỗi chế độ mới thêm một mục ở đây, một tệp trong `modes/`
 * và một nhánh trong `DatabaseView`. Thanh chọn (`DbModeBar`) tự ẩn khi chỉ có một chế độ nên giao diện cũ không đổi.
 *
 * Nhãn và gợi ý là hàm để đổi theo ngôn ngữ ngay lúc vẽ (`tr()` đọc ngôn ngữ hiện tại).
 */
export type DbModeId =
  | 'physical'
  | 'conceptual'
  | 'uml'
  | 'dependency'
  | 'cascade'
  | 'crud'
  | 'flows'
  | 'dfd'
  | 'relational'
  | 'dictionary'
  | 'stats'

export type DbModeGroupId = 'structure' | 'behavior' | 'docs'

export interface DbModeDef<T extends string = DbModeId> {
  id: T
  group: DbModeGroupId
  icon: IconName
  /** Vẽ trên canvas (React Flow): hiện "Diagram Paper" và "Vừa khung". Chế độ tài liệu thì không. */
  canvas: boolean
  label: () => string
  /** Một câu bắt đầu bằng "Dùng khi:" giúp sinh viên chọn đúng sơ đồ; hiện ở tooltip. */
  hint: () => string
}

/** Phần của định nghĩa chế độ mà thanh chọn cần; tách riêng để thanh không phụ thuộc vào khả năng riêng của vỏ (như `canvas`). */
export type DbModeBarItem<T extends string = DbModeId> = Omit<DbModeDef<T>, 'canvas'>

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
    canvas: true,
    label: () => tr('ERD vật lý'),
    hint: () => tr('Dùng khi: xem đúng bảng, cột và khoá ngoại như trong cơ sở dữ liệu thật')
  },
  {
    id: 'conceptual',
    group: 'structure',
    icon: 'graph',
    canvas: true,
    label: () => tr('ERD khái niệm'),
    hint: () => tr('Dùng khi: vẽ ERD đúng kiểu giáo trình, chỉ thực thể, quan hệ và bản số')
  },
  {
    id: 'uml',
    group: 'structure',
    icon: 'arch',
    canvas: true,
    label: () => tr('UML class'),
    hint: () => tr('Dùng khi: vẽ sơ đồ lớp UML từ các bảng, mỗi lớp có thuộc tính kèm kiểu và các đường kết hợp có bội số')
  },
  {
    id: 'dependency',
    group: 'structure',
    icon: 'flows',
    canvas: true,
    label: () => tr('Phụ thuộc'),
    hint: () => tr('Dùng khi: biết bảng nào tạo trước, xoá trước, bảng nào là trung tâm và có vòng khoá ngoại không')
  },
  {
    id: 'cascade',
    group: 'structure',
    icon: 'tree',
    canvas: false,
    label: () => tr('Xoá dây chuyền'),
    hint: () => tr('Dùng khi: xem điều gì xảy ra với dữ liệu liên quan khi xoá một bản ghi (CASCADE, RESTRICT, SET NULL)')
  },
  {
    id: 'crud',
    group: 'behavior',
    icon: 'cluster',
    canvas: false,
    label: () => tr('Ma trận CRUD'),
    hint: () => tr('Dùng khi: biết tệp, khối hoặc hàm nào tạo, đọc, sửa, xoá dữ liệu của bảng nào (bài tập ma trận CRUD)')
  },
  {
    id: 'flows',
    group: 'behavior',
    icon: 'share',
    canvas: false,
    label: () => tr('Luồng truy cập dữ liệu'),
    hint: () => tr('Dùng khi: theo dõi một yêu cầu đi từ route hay lệnh qua các hàm tới bảng nào (sơ đồ tuần tự)')
  },
  {
    id: 'dfd',
    group: 'behavior',
    icon: 'map',
    canvas: false,
    label: () => tr('Luồng dữ liệu (DFD)'),
    hint: () => tr('Dùng khi: vẽ DFD cho đồ án, cần thấy tác nhân, tiến trình và kho dữ liệu đọc ghi bảng nào')
  },
  {
    id: 'relational',
    group: 'docs',
    icon: 'report',
    canvas: false,
    label: () => tr('Lược đồ quan hệ'),
    hint: () => tr('Dùng khi: viết báo cáo, cần dạng SinhVien(MaSV, HoTen, #MaLop)')
  },
  {
    id: 'dictionary',
    group: 'docs',
    icon: 'bookmark',
    canvas: false,
    label: () => tr('Từ điển dữ liệu'),
    hint: () => tr('Dùng khi: mô tả từng cột (kiểu, NULL, khoá, mặc định) trong báo cáo hoặc đồ án')
  },
  {
    id: 'stats',
    group: 'docs',
    icon: 'chart',
    canvas: false,
    label: () => tr('Thống kê'),
    hint: () => tr('Dùng khi: cần con số tổng quan và biết bảng nào nhiều cột nhất, là trung tâm, đứng riêng hay thiếu khoá chính')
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

const RECENT_MODES_KEY = 'nexgraph.db.recentModes'
/** Ba tab nhanh khi người dùng chưa chọn gì: một góc nhìn cho mỗi việc hay làm nhất. */
const DEFAULT_QUICK_MODES = ['physical', 'conceptual', 'crud']
export const QUICK_MODE_COUNT = 3

export function readRecentModes(): readonly string[] {
  try {
    const raw: unknown = JSON.parse(localStorage.getItem(RECENT_MODES_KEY) ?? '[]')
    return Array.isArray(raw) ? raw.filter((id): id is string => typeof id === 'string') : []
  } catch {
    return []
  }
}

export function storeRecentModes(ids: readonly string[]): void {
  try {
    localStorage.setItem(RECENT_MODES_KEY, JSON.stringify(ids))
  } catch {
    /* bỏ qua lỗi storage */
  }
}

/**
 * Các chế độ hiện dạng tab nhanh: chế độ đang xem, rồi các chế độ dùng gần nhất, thiếu thì bù bằng mặc định.
 * Trả về theo thứ tự khai báo để bấm qua lại giữa các tab không làm chúng đổi chỗ.
 */
export function quickModes<M extends { id: string }>(modes: readonly M[], recent: readonly string[], active: string): M[] {
  const picked = new Set<string>()
  for (const id of [active, ...recent, ...DEFAULT_QUICK_MODES, ...modes.map((mode) => mode.id)]) {
    if (picked.size >= QUICK_MODE_COUNT) break
    if (modes.some((mode) => mode.id === id)) picked.add(id)
  }
  return modes.filter((mode) => picked.has(mode.id))
}
