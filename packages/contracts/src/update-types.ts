/** Giai đoạn trong vòng đời kiểm tra, tải và cài đặt bản cập nhật NexGraph. */
export type UpdatePhase =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'ready'
  | 'up-to-date'
  | 'error'
  | 'unsupported'

/** Trạng thái cập nhật phát từ Main xuống Renderer (`update:state-changed`). */
export interface UpdateState {
  phase: UpdatePhase
  currentVersion: string
  platform: 'win32' | 'darwin' | 'other'
  /** Phiên bản mới hơn tìm thấy trên GitHub Releases. */
  availableVersion?: string
  /** Kích thước tệp cài đặt (byte) lấy từ `latest.yml` / `latest-mac.yml` / GitHub Releases. */
  sizeBytes?: number
  /** Đường dẫn trang phát hành (đã xác thực `https://github.com/twotnguyen/nexgraph/releases/...`). */
  releaseUrl?: string
  /** Tiến độ tải 0..100. */
  percent?: number
  transferredBytes?: number
  totalBytes?: number
  bytesPerSecond?: number
  /** `true` khi nền tảng hiện tại hỗ trợ tự tải, xác thực SHA-512, cài đè và khởi động lại trong app. */
  canAutoInstall: boolean
  /** `true` khi bộ cài hiện tại có chữ ký số hệ điều hành (Authenticode / Apple Developer ID). */
  signed: boolean
  /** Thông điệp ngắn gọn (đã dịch theo ngôn ngữ hiện hành). */
  message?: string
  /** Mô tả chi tiết / hướng dẫn xử lý khi cần. */
  detail?: string
  /** `true` nếu trạng thái xuất phát từ lượt người dùng bấm kiểm tra/tải thủ công. */
  manual?: boolean
  /** Người dùng đã tạm ẩn banner nổi (vẫn xem được trong Cài đặt → Giới thiệu). */
  dismissed?: boolean
  /** Đã lên lịch cài đè khi cửa sổ đóng xong. */
  installOnQuit?: boolean
}
