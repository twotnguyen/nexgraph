/** Danh sách AI agent được dò trên máy (W4.3): lệnh CLI, thư mục cấu hình theo OS và loại tích hợp hỗ trợ. */
import type { AgentId, IntegrationPart } from './integration-types'

export type RuntimeAgentPlatform = 'darwin' | 'win32' | 'linux'

export interface RuntimeAgentDef {
  id: AgentId
  /** Tên hiển thị cho người dùng. */
  ten: string
  /** Các tên lệnh cần dò trên PATH (không bao giờ chạy). */
  cli: readonly string[]
  /** Thư mục cấu hình theo OS, dùng `~`, `%USERPROFILE%`, `%APPDATA%`, `%LOCALAPPDATA%`. Chỉ kiểm tồn tại. */
  configDirs: Readonly<Partial<Record<RuntimeAgentPlatform, readonly string[]>>>
  /** Loại tích hợp NexGraph hỗ trợ cho agent này. */
  supports: readonly IntegrationPart[]
}

export interface DetectedAgent {
  id: AgentId
  ten: string
  installed: boolean
  binaryPath?: string
  configDir?: string
  nexgraphConfigured: boolean
  /** Lỗi quyền truy cập khi dò: UI hiện "Không rõ" thay vì "Không thấy". */
  unknown?: boolean
}
