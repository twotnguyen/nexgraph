import { createContext, useContext, useEffect, useRef, useSyncExternalStore } from 'react'
import { BASE_KEYMAPS, type BaseKeymapId, type PlatformKeySpec } from './baseKeymaps'

export type { PlatformKeySpec }

/** Ngữ cảnh thực thi của một lệnh để giải quyết xung đột và ưu tiên Specific Scope > Contextual > Global. */
export type CommandScope =
  | 'global'
  | 'editor'
  | 'diff'
  | 'terminal'
  | 'tree'
  | 'search'
  | 'agent'
  | 'canvas'
  | 'view'
  | 'image'
  | 'markdown'
  | 'csv'
  | 'svg'
  | 'debug'
  | 'dialog'

export type ActiveFileKind = 'code' | 'markdown' | 'csv' | 'svg' | 'image' | 'sqlite' | 'other' | null
export type DebugStatus = 'idle' | 'running' | 'stopped'

/** Trạng thái ngữ cảnh runtime do các màn/panel đồng bộ vào bộ phân phối phím tắt. */
export interface RuntimeKeyContext {
  activeView: string | null
  activeFileKind: ActiveFileKind
  debugStatus: DebugStatus
  agentBusy: boolean
  hasPendingApproval: boolean
  vimMode: boolean
  vimInsert: boolean
  splitOpen: boolean
  canPinReport: boolean
}

/** Ảnh chụp ngữ cảnh đầy đủ kết hợp từ DOM target hiện tại và RuntimeKeyContext. */
export interface KeyContext extends RuntimeKeyContext {
  inputFocus: boolean
  editorFocus: boolean
  diffFocus: boolean
  terminalFocus: boolean
  treeFocus: boolean
  searchFocus: boolean
  agentFocus: boolean
  canvasFocus: boolean
  imageFocus: boolean
  viewShellFocus: boolean
  dialogOpen: boolean
  markdownTab: boolean
  csvTab: boolean
  svgTab: boolean
  debugStopped: boolean
  debugNotStopped: boolean
  fileTabActive: boolean
}

/**
 * Lệnh của ứng dụng: danh sách tĩnh (để bảng lệnh, Cheatsheet và trang Phím tắt biết mọi lệnh) cộng handler do màn đang mở gắn vào.
 * Phím viết dạng "mod+shift+p" hoặc { win, mac }; hợp âm hai bước cách nhau dấu cách ("mod+k mod+t"). mod = ⌘ trên macOS, Ctrl nơi khác.
 */
export interface CommandDef {
  id: string
  title: string
  category: string
  key?: PlatformKeySpec
  keywords?: string
  /** Phạm vi thực thi, mặc định 'global'. */
  scope?: CommandScope
  /** Điều kiện bổ sung đánh giá trên KeyContext (hỗ trợ !, &&, ||). */
  when?: string
  /** Cho phép vượt xterm TTY khi focus đang ở Terminal (chỉ đúng 17 lệnh 1 bước theo đặc tả Nhóm 13A). */
  terminalSkipShell?: boolean
  /** Cho phép chạy trước monaco-vim khi editor đang ở Normal/Visual mode. */
  vimAllow?: boolean
  /** Lệnh global fallback (ví dụ App Zoom) nhường cho scope cụ thể hơn mà không xem là xung đột phím. */
  contextualFallback?: boolean
  /** Đánh dấu lệnh cũ giữ lại tương thích ngược. */
  deprecated?: boolean
}

/** Lệnh dựng sẵn; extension thêm lệnh vào cuối bằng `addCommands`. */
export const COMMANDS: CommandDef[] = [
  // --- Nhóm 1: Ứng dụng, Cửa sổ, Bảng lệnh & Trợ giúp ---
  { id: 'command_palette.toggle', category: 'Bảng lệnh', title: 'Mở bảng lệnh', key: 'mod+shift+p', scope: 'global', terminalSkipShell: true, vimAllow: true },
  { id: 'command_palette.graph', category: 'Bảng lệnh', title: 'Bảng lệnh nhanh đồ thị', key: 'mod+k mod+k', scope: 'global', vimAllow: true },
  { id: 'picker.reopen', category: 'Ứng dụng', title: 'Mở lại bộ chọn gần đây', key: 'mod+k mod+p', scope: 'global', vimAllow: true },
  { id: 'help.shortcuts', category: 'Ứng dụng', title: 'Mở bảng tra cứu nhanh phím tắt', key: 'mod+k /', keywords: 'shortcuts cheatsheet help phim tat', scope: 'global', vimAllow: true },
  { id: 'settings.open', category: 'Ứng dụng', title: 'Mở cài đặt', key: 'mod+,', scope: 'global', vimAllow: true },
  { id: 'keymap.open', category: 'Ứng dụng', title: 'Mở phím tắt', key: 'mod+k mod+s', scope: 'global', vimAllow: true },
  { id: 'theme_selector.toggle', category: 'Giao diện', title: 'Chọn chủ đề màu', key: 'mod+k mod+t', scope: 'global', vimAllow: true },
  { id: 'extensions.open', category: 'Ứng dụng', title: 'Mở trang Extension', key: 'mod+shift+x', keywords: 'extensions plugins', scope: 'global' },
  { id: 'window.new', category: 'Ứng dụng', title: 'Cửa sổ mới', key: 'mod+shift+n', scope: 'global' },
  { id: 'window.close', category: 'Ứng dụng', title: 'Đóng cửa sổ', scope: 'global' },
  { id: 'window.toggle_fullscreen', category: 'Ứng dụng', title: 'Bật/tắt toàn màn hình cửa sổ', key: { win: 'f11', mac: 'mod+ctrl+f' }, keywords: 'fullscreen toan man hinh', scope: 'global', when: 'debugNotStopped' },
  { id: 'projects.open', category: 'Ứng dụng', title: 'Về danh sách dự án', key: 'mod+k p', scope: 'global', vimAllow: true },
  { id: 'notifications.toggle', category: 'Ứng dụng', title: 'Mở trung tâm thông báo', key: 'mod+k n', scope: 'global', vimAllow: true },
  { id: 'notification.clear', category: 'Ứng dụng', title: 'Xoá tất cả thông báo', scope: 'global' },
  { id: 'licenses.open', category: 'Ứng dụng', title: 'Giấy phép mã nguồn mở', scope: 'global' },
  { id: 'app.zoom_in', category: 'Ứng dụng', title: 'Phóng to cửa sổ ứng dụng', key: 'mod+=', keywords: 'zoom in', scope: 'global', contextualFallback: true },
  { id: 'app.zoom_out', category: 'Ứng dụng', title: 'Thu nhỏ cửa sổ ứng dụng', key: 'mod+-', keywords: 'zoom out', scope: 'global', contextualFallback: true },
  { id: 'app.zoom_reset', category: 'Ứng dụng', title: 'Đặt lại độ phóng cửa sổ', key: 'mod+0', keywords: 'zoom reset', scope: 'global', contextualFallback: true },

  // --- Nhóm 2: Tệp, Thư mục & Cây tệp ---
  { id: 'file_finder.toggle', category: 'Tệp', title: 'Tìm và mở tệp', key: 'mod+p', scope: 'global' },
  { id: 'file.new', category: 'Tệp', title: 'Tệp văn bản mới', key: 'mod+n', scope: 'global' },
  { id: 'file.new_dialog', category: 'Tệp', title: 'Tệp mới…', scope: 'global' },
  { id: 'file.open', category: 'Tệp', title: 'Mở tệp…', key: 'mod+o', scope: 'global' },
  { id: 'folder.open', category: 'Tệp', title: 'Mở thư mục…', key: 'mod+k mod+o', scope: 'global', vimAllow: true },
  { id: 'file.open_recent', category: 'Tệp', title: 'Mở gần đây', key: 'mod+k mod+r', scope: 'global', vimAllow: true },
  { id: 'file.save', category: 'Tệp', title: 'Lưu tệp', key: 'mod+s', keywords: 'save luu', scope: 'global', vimAllow: true },
  { id: 'file.save_as', category: 'Tệp', title: 'Lưu thành…', key: 'mod+shift+s', scope: 'global', vimAllow: true },
  { id: 'file.save_all', category: 'Tệp', title: 'Lưu tất cả', key: 'mod+k s', scope: 'global', vimAllow: true },
  { id: 'file.toggle_auto_save', category: 'Tệp', title: 'Bật/tắt tự động lưu', keywords: 'auto save autosave', scope: 'global' },
  { id: 'file.revert', category: 'Tệp', title: 'Hoàn tác tệp', scope: 'global' },
  { id: 'folder.close', category: 'Tệp', title: 'Đóng thư mục', key: 'mod+k f', scope: 'global', vimAllow: true },
  { id: 'explorer.toggle', category: 'Bảng công cụ', title: 'Hiện cây tệp', key: 'mod+shift+e', scope: 'global' },
  { id: 'tree.reveal_active', category: 'Tệp', title: 'Hiện tệp đang mở trong cây tệp', key: 'mod+k shift+e', keywords: 'reveal explorer active file', scope: 'global', vimAllow: true },

  // --- Nhóm 3: Thẻ, Chia khung & Bố cục ---
  { id: 'tab.close', category: 'Thẻ', title: 'Đóng thẻ đang mở', key: 'mod+w', scope: 'global' },
  { id: 'editor.close_f4', category: 'Thẻ', title: 'Đóng editor', key: 'ctrl+f4', scope: 'editor' },
  { id: 'tab.reopen', category: 'Thẻ', title: 'Mở lại thẻ vừa đóng', key: 'mod+shift+t', scope: 'global' },
  { id: 'tab.next_mru', category: 'Thẻ', title: 'Chuyển sang thẻ dùng gần đây', key: 'ctrl+tab', scope: 'global' },
  { id: 'tab.previous_mru', category: 'Thẻ', title: 'Chuyển ngược thẻ dùng gần đây', key: 'ctrl+shift+tab', scope: 'global' },
  { id: 'tab.next', category: 'Thẻ', title: 'Chuyển sang thẻ kế tiếp', key: { win: 'ctrl+pagedown', mac: 'mod+alt+arrowright' }, keywords: 'next tab', scope: 'global' },
  { id: 'tab.previous', category: 'Thẻ', title: 'Chuyển về thẻ trước', key: { win: 'ctrl+pageup', mac: 'mod+alt+arrowleft' }, keywords: 'previous tab', scope: 'global' },
  ...Array.from({ length: 10 }, (_, n): CommandDef => ({
    id: `tab.activate_${n}`,
    category: 'Thẻ',
    title: n ? `Mở thẻ ${n}` : 'Mở thẻ cuối',
    // Windows: ctrl+0 trùng mod+0 (Zoom 100%) nên thẻ cuối dùng alt+0; macOS dùng ctrl+0 đối xứng ctrl+1..9 và tránh ⌥0 (º).
    key: n ? `ctrl+${n}` : { win: 'alt+0', mac: 'ctrl+0' },
    scope: 'global'
  })),
  { id: 'tab.pin', category: 'Thẻ', title: 'Ghim / bỏ ghim thẻ', key: 'mod+k shift+enter', scope: 'global', vimAllow: true },
  { id: 'tab.close_all', category: 'Thẻ', title: 'Đóng tất cả thẻ tài liệu', key: 'mod+k w', keywords: 'close all tabs', scope: 'global', vimAllow: true },
  { id: 'tab.close_others', category: 'Thẻ', title: 'Đóng các thẻ tài liệu khác', key: 'mod+k shift+w', keywords: 'close other tabs', scope: 'global', vimAllow: true },
  { id: 'dock.left', category: 'Bảng công cụ', title: 'Ẩn / hiện bảng bên trái', key: 'mod+b', scope: 'global' },
  { id: 'dock.right', category: 'Bảng công cụ', title: 'Ẩn / hiện bảng bên phải', key: 'alt+shift+b', scope: 'global' },
  { id: 'dock.all', category: 'Bảng công cụ', title: 'Ẩn / hiện tất cả bảng', key: 'mod+k z', keywords: 'zen mode focus', scope: 'global', vimAllow: true },
  { id: 'dock.bottom', category: 'Terminal', title: 'Ẩn / hiện terminal', key: 'mod+j', scope: 'global' },
  { id: 'view.zoom_pane', category: 'Xem', title: 'Phóng to cửa sổ đang chọn', key: 'mod+k shift+z', scope: 'global', vimAllow: true },
  { id: 'view.centered_layout', category: 'Xem', title: 'Bố cục giữa', key: 'mod+k shift+m', scope: 'global', vimAllow: true },
  { id: 'editor.split_right', category: 'Editor', title: 'Chia đôi sang phải / bỏ chia đôi', key: 'mod+\\', scope: 'editor' },
  { id: 'editor.split_up', category: 'Editor', title: 'Chia đôi lên trên / bỏ chia đôi', scope: 'editor' },
  { id: 'editor.split_down', category: 'Editor', title: 'Chia đôi xuống dưới / bỏ chia đôi', scope: 'editor' },
  { id: 'editor.split_left', category: 'Editor', title: 'Chia đôi sang trái / bỏ chia đôi', scope: 'editor' },
  { id: 'editor.split_toggle_mode', category: 'Editor', title: 'Đổi chế độ chia đôi (Mirror / Twin)', key: 'mod+alt+\\', keywords: 'split twin mirror', scope: 'editor', when: 'editorFocus && splitOpen' },
  { id: 'editor.focus_split_left', category: 'Editor', title: 'Chuyển tiêu điểm khung chia đôi trái', key: 'mod+k arrowleft', keywords: 'focus split diff left', scope: 'editor', when: 'editorFocus || diffFocus', vimAllow: true },
  { id: 'editor.focus_split_right', category: 'Editor', title: 'Chuyển tiêu điểm khung chia đôi phải', key: 'mod+k arrowright', keywords: 'focus split diff right', scope: 'editor', when: 'editorFocus || diffFocus', vimAllow: true },
  { id: 'focus.next_part', category: 'Editor', title: 'Chuyển tiêu điểm sang phần tiếp theo', key: 'mod+f6', scope: 'global', terminalSkipShell: true },
  { id: 'focus.previous_part', category: 'Editor', title: 'Chuyển tiêu điểm sang phần trước đó', key: 'mod+shift+f6', scope: 'global', terminalSkipShell: true },
  { id: 'focus.editor', category: 'Editor', title: 'Trả tiêu điểm về Editor', key: 'mod+k mod+e', keywords: 'focus editor main', scope: 'global', vimAllow: true },

  // --- Nhóm 4: 17 Góc nhìn, Thanh bên & Điều hướng ---
  { id: 'view.overview', category: 'Xem', title: 'Tổng quan', key: 'mod+k 1', scope: 'global', vimAllow: true },
  { id: 'view.arch', category: 'Xem', title: 'Kiến trúc', key: 'mod+k 2', scope: 'global', vimAllow: true },
  { id: 'view.map', category: 'Xem', title: 'Bản đồ', key: 'mod+k 3', scope: 'global', vimAllow: true },
  { id: 'view.flows', category: 'Xem', title: 'Luồng', key: 'mod+k 4', scope: 'global', vimAllow: true },
  { id: 'view.database', category: 'Xem', title: 'Cơ sở dữ liệu', key: 'mod+k 5', scope: 'global', vimAllow: true },
  { id: 'view.graph', category: 'Xem', title: 'Graph', key: 'mod+k 6', scope: 'global', vimAllow: true },
  { id: 'view.report', category: 'Xem', title: 'Báo cáo', key: 'mod+k 7', scope: 'global', vimAllow: true },
  { id: 'view.study', category: 'Xem', title: 'Học dự án', key: 'mod+k 8', scope: 'global', vimAllow: true },
  { id: 'view.upgrades', category: 'Xem', title: 'Nâng cấp', key: 'mod+k 9', scope: 'global', vimAllow: true },
  { id: 'view.pages', category: 'Xem', title: 'Sơ đồ', key: 'mod+k 0', scope: 'global', vimAllow: true },
  { id: 'view.c4', category: 'Xem', title: 'Kiến trúc C4', key: 'mod+k shift+c', scope: 'global', vimAllow: true },
  { id: 'view.api', category: 'Xem', title: 'API', key: 'mod+k shift+a', scope: 'global', vimAllow: true },
  { id: 'view.screens', category: 'Xem', title: 'Màn hình', key: 'mod+k shift+s', scope: 'global', vimAllow: true },
  { id: 'view.stack', category: 'Xem', title: 'Tech stack', key: 'mod+k shift+k', scope: 'global', vimAllow: true },
  { id: 'view.infra', category: 'Xem', title: 'Hạ tầng & Cấu hình', key: 'mod+k shift+i', scope: 'global', vimAllow: true },
  { id: 'view.history', category: 'Xem', title: 'Lịch sử', key: 'mod+k shift+y', scope: 'global', vimAllow: true },
  { id: 'view.prs', category: 'Xem', title: 'Pull request', key: 'mod+k shift+p', scope: 'global', vimAllow: true },
  { id: 'view.tree', category: 'Xem', title: 'Cây', scope: 'global', deprecated: true },
  { id: 'project.overview', category: 'Dự án', title: 'Về tổng quan dự án', scope: 'global' },
  { id: 'view.pin_to_report', category: 'Xem', title: 'Ghim góc nhìn hiện tại vào báo cáo', key: 'mod+alt+shift+p', keywords: 'pin report', scope: 'view' },
  { id: 'navigation.back', category: 'Điều hướng', title: 'Quay lại', key: { win: 'alt+arrowleft', mac: 'ctrl+-' }, scope: 'global', when: '!inputFocus && !dialogOpen' },
  { id: 'navigation.forward', category: 'Điều hướng', title: 'Tiến tới', key: { win: 'alt+arrowright', mac: 'ctrl+shift+-' }, scope: 'global', when: '!inputFocus && !dialogOpen' },
  { id: 'changes.toggle', category: 'Bảng công cụ', title: 'Hiện thay đổi và vùng ảnh hưởng', key: 'mod+k a', scope: 'global', vimAllow: true },
  { id: 'tour.toggle', category: 'Bảng công cụ', title: 'Hiện tour dự án', key: 'mod+k t', scope: 'global', vimAllow: true },
  { id: 'outline.toggle', category: 'Bảng công cụ', title: 'Hiện bảng ký hiệu tệp (Outline)', key: 'mod+k o', keywords: 'outline symbols', scope: 'global', vimAllow: true },

  // --- Nhóm 5 & 6: Canvas Contextual Zoom, Đồ thị & Trình xem tệp ---
  { id: 'canvas.zoom_in', category: 'Xem', title: 'Phóng to Canvas', key: 'mod+=', keywords: 'canvas zoom in', scope: 'canvas' },
  { id: 'canvas.zoom_out', category: 'Xem', title: 'Thu nhỏ Canvas', key: 'mod+-', keywords: 'canvas zoom out', scope: 'canvas' },
  { id: 'canvas.zoom_reset', category: 'Xem', title: 'Đặt lại độ phóng Canvas', key: 'mod+0', keywords: 'canvas zoom reset', scope: 'canvas' },
  { id: 'canvas.fit_to_view', category: 'Xem', title: 'Vừa khung xem Canvas', key: 'mod+shift+0', keywords: 'canvas fit view', scope: 'canvas' },
  { id: 'graph.export', category: 'Đồ thị', title: 'Xuất đồ thị', key: 'mod+k e', scope: 'global', vimAllow: true },
  { id: 'graph.reindex', category: 'Đồ thị', title: 'Index lại dự án', key: 'mod+k r', scope: 'global', vimAllow: true },
  { id: 'graph.index_options', category: 'Đồ thị', title: 'Tuỳ chọn index…', key: 'mod+k x', scope: 'global', vimAllow: true },
  { id: 'graph.recluster', category: 'Đồ thị', title: 'Gom cụm lại', key: 'mod+k u', scope: 'global', vimAllow: true },
  { id: 'graph.ask', category: 'Đồ thị', title: 'Hỏi đồ thị', key: 'mod+k q', scope: 'global', vimAllow: true },
  { id: 'graph.shortest_path', category: 'Đồ thị', title: 'Tìm đường ngắn nhất', key: 'mod+k j', scope: 'global', vimAllow: true },
  { id: 'graph.integrations', category: 'Đồ thị', title: 'Cài tích hợp trợ lý AI…', key: 'mod+k i', scope: 'global', vimAllow: true },
  { id: 'graph.verify', category: 'Đồ thị', title: 'Kiểm chứng thay đổi', key: 'mod+k y', scope: 'global', vimAllow: true },
  { id: 'markdown.preview', category: 'Markdown', title: 'Mở / đóng xem trước Markdown', key: 'mod+shift+v', scope: 'markdown' },
  { id: 'markdown.preview_side', category: 'Markdown', title: 'Xem trước Markdown bên cạnh', key: 'mod+k v', scope: 'markdown', vimAllow: true },
  { id: 'table.preview', category: 'CSV/TSV', title: 'Chuyển giữa dạng bảng và mã nguồn', key: 'mod+shift+v', scope: 'csv' },
  { id: 'svg.toggle_source', category: 'Ảnh', title: 'Chuyển giữa xem ảnh SVG và mã nguồn', key: 'mod+shift+v', keywords: 'svg source preview', scope: 'svg' },
  { id: 'image.zoom_in', category: 'Ảnh', title: 'Phóng to ảnh', key: 'mod+=', scope: 'image' },
  { id: 'image.zoom_out', category: 'Ảnh', title: 'Thu nhỏ ảnh', key: 'mod+-', scope: 'image' },
  { id: 'image.reset_zoom', category: 'Ảnh', title: 'Đặt lại độ phóng ảnh', key: 'mod+0', scope: 'image' },
  { id: 'image.fit_to_view', category: 'Ảnh', title: 'Vừa khung xem', key: 'mod+shift+0', scope: 'image' },

  // --- Nhóm 7 & 8: Soạn thảo Mã nguồn & LSP ---
  { id: 'editor.toggle_read_only', category: 'Editor', title: 'Bật/tắt chế độ chỉ đọc cho thẻ', key: 'mod+k shift+r', scope: 'editor', vimAllow: true },
  { id: 'editor.toggle_vim', category: 'Editor', title: 'Bật/tắt chế độ Vim', scope: 'editor' },
  { id: 'editor.goto_line', category: 'Editor', title: 'Đi đến dòng', key: 'ctrl+g', scope: 'editor' },
  { id: 'editor.document_symbols', category: 'Editor', title: 'Tìm ký hiệu trong tệp', key: 'mod+shift+o', scope: 'editor' },
  { id: 'editor.workspace_symbols', category: 'Editor', title: 'Tìm ký hiệu trong dự án', key: 'mod+t', scope: 'global' },
  { id: 'editor.diagnostics', category: 'Editor', title: 'Hiện lỗi trong dự án', key: 'mod+shift+m', scope: 'global' },
  { id: 'editor.rename', category: 'Editor', title: 'Đổi tên ký hiệu', key: 'f2', scope: 'editor' },
  { id: 'editor.definition', category: 'Editor', title: 'Đi tới định nghĩa', key: 'f12', keywords: 'go to definition', scope: 'editor' },
  { id: 'editor.peek_definition', category: 'Editor', title: 'Xem nhanh định nghĩa', key: 'alt+f12', keywords: 'peek definition', scope: 'editor' },
  { id: 'editor.implementation', category: 'Editor', title: 'Đi đến phần triển khai', key: 'mod+f12', scope: 'editor' },
  { id: 'editor.declaration', category: 'Editor', title: 'Đi đến khai báo', key: 'ctrl+alt+f12', scope: 'editor' },
  { id: 'editor.type_definition', category: 'Editor', title: 'Đi đến định nghĩa kiểu', key: 'alt+shift+f12', scope: 'editor' },
  { id: 'editor.references', category: 'Editor', title: 'Tìm tham chiếu', key: 'shift+f12', scope: 'editor' },
  { id: 'editor.next_diagnostic', category: 'Editor', title: 'Lỗi tiếp theo', key: 'f8', scope: 'editor' },
  { id: 'editor.previous_diagnostic', category: 'Editor', title: 'Lỗi trước đó', key: 'shift+f8', scope: 'editor' },
  { id: 'editor.format', category: 'Editor', title: 'Định dạng tệp', key: 'alt+shift+f', scope: 'editor' },
  { id: 'editor.code_actions', category: 'Editor', title: 'Thao tác mã', key: 'mod+.', scope: 'editor' },
  { id: 'editor.fold', category: 'Editor', title: 'Thu gọn vùng mã tại con trỏ', key: { win: 'mod+shift+[', mac: 'mod+alt+[' }, keywords: 'fold collapse', scope: 'editor' },
  { id: 'editor.unfold', category: 'Editor', title: 'Mở rộng vùng mã tại con trỏ', key: { win: 'mod+shift+]', mac: 'mod+alt+]' }, keywords: 'unfold expand', scope: 'editor' },
  { id: 'editor.toggle_fold_all', category: 'Editor', title: 'Bật/tắt thu gọn tất cả', key: 'mod+k mod+l', scope: 'editor', vimAllow: true },
  { id: 'editor.toggle_bookmark', category: 'Editor', title: 'Bật/tắt dấu trang dòng', key: 'mod+k b', scope: 'editor', vimAllow: true },
  { id: 'editor.next_bookmark', category: 'Editor', title: 'Dấu trang tiếp theo', key: { win: 'alt+pagedown', mac: 'mod+alt+arrowdown' }, scope: 'editor' },
  { id: 'editor.previous_bookmark', category: 'Editor', title: 'Dấu trang trước đó', key: { win: 'alt+pageup', mac: 'mod+alt+arrowup' }, scope: 'editor' },
  { id: 'editor.view_bookmarks', category: 'Editor', title: 'Xem danh sách dấu trang', scope: 'editor' },
  { id: 'editor.select_larger', category: 'Editor', title: 'Mở rộng vùng chọn theo cú pháp', key: { win: 'alt+shift+arrowright', mac: 'mod+alt+shift+arrowright' }, scope: 'editor' },
  { id: 'editor.select_smaller', category: 'Editor', title: 'Thu hẹp vùng chọn theo cú pháp', key: { win: 'alt+shift+arrowleft', mac: 'mod+alt+shift+arrowleft' }, scope: 'editor' },
  { id: 'editor.next_syntax', category: 'Editor', title: 'Chọn node cú pháp tiếp theo', key: 'mod+k arrowdown', scope: 'editor', vimAllow: true },
  { id: 'editor.previous_syntax', category: 'Editor', title: 'Chọn node cú pháp trước đó', key: 'mod+k arrowup', scope: 'editor', vimAllow: true },
  { id: 'editor.call_hierarchy_incoming', category: 'Editor', title: 'Xem lời gọi đến', key: 'mod+k h', scope: 'editor', vimAllow: true },
  { id: 'editor.call_hierarchy_outgoing', category: 'Editor', title: 'Xem lời gọi đi', key: 'mod+k shift+h', scope: 'editor', vimAllow: true },
  { id: 'hierarchy.switch_direction', category: 'Editor', title: 'Đổi hướng lời gọi', key: 'mod+k mod+shift+h', scope: 'global', vimAllow: true },
  { id: 'hierarchy.back', category: 'Editor', title: 'Quay lại lời gọi trước', scope: 'global' },
  { id: 'editor.open_multibuffer', category: 'Editor', title: 'Mở multibuffer', key: 'mod+k m', scope: 'global', vimAllow: true },
  { id: 'editor.font.zoom_in', category: 'Editor', title: 'Phóng to cỡ chữ Editor', key: 'mod+=', keywords: 'font zoom in', scope: 'editor', when: 'editorFocus' },
  { id: 'editor.font.zoom_out', category: 'Editor', title: 'Thu nhỏ cỡ chữ Editor', key: 'mod+-', keywords: 'font zoom out', scope: 'editor', when: 'editorFocus' },
  { id: 'editor.font.zoom_reset', category: 'Editor', title: 'Đặt lại cỡ chữ Editor', key: 'mod+0', keywords: 'font zoom reset', scope: 'editor', when: 'editorFocus' },
  { id: 'editor.toggle_line_numbers', category: 'Editor', title: 'Bật/tắt số dòng', key: 'mod+;', scope: 'editor' },
  { id: 'editor.toggle_minimap', category: 'Editor', title: 'Bật/tắt bản đồ thu nhỏ', key: 'mod+alt+m', keywords: 'minimap', scope: 'editor' },
  { id: 'editor.toggle_soft_wrap', category: 'Editor', title: 'Bật/tắt xuống dòng mềm', key: 'alt+z', keywords: 'word wrap', scope: 'editor' },
  { id: 'editor.toggle_whitespace', category: 'Editor', title: 'Bật/tắt khoảng trắng', key: 'mod+k mod+w', scope: 'editor', vimAllow: true },
  { id: 'editor.toggle_sticky_scroll', category: 'Editor', title: 'Bật/tắt cuộn dính', key: 'mod+alt+s', scope: 'editor' },
  { id: 'editor.toggle_breadcrumbs', category: 'Editor', title: 'Bật/tắt thanh điều hướng', key: 'mod+alt+shift+c', scope: 'editor' },
  { id: 'editor.toggle_inlay_hints', category: 'Editor', title: 'Bật/tắt gợi ý trong dòng', key: 'mod+alt+shift+i', scope: 'editor' },
  { id: 'editor.toggle_semantic_highlights', category: 'Editor', title: 'Bật/tắt tô sáng ngữ nghĩa', key: 'mod+alt+shift+s', scope: 'editor' },
  { id: 'editor.toggle_code_lens', category: 'Editor', title: 'Bật/tắt Code Lens', key: 'mod+alt+shift+l', scope: 'editor' },
  { id: 'editor.toggle_colorize_brackets', category: 'Editor', title: 'Bật/tắt tô màu ngoặc', key: 'mod+alt+shift+b', scope: 'editor' },
  { id: 'editor.toggle_auto_signature_help', category: 'Editor', title: 'Bật/tắt gợi ý chữ ký tự động', key: 'mod+alt+shift+g', scope: 'editor' },
  { id: 'editor.toggle_inline_diagnostics', category: 'Editor', title: 'Bật/tắt chẩn đoán trong dòng', key: 'mod+alt+shift+d', scope: 'editor' },
  { id: 'editor.toggle_hover', category: 'Editor', title: 'Bật/tắt thông tin khi di chuột', key: 'mod+alt+shift+e', scope: 'editor' },
  { id: 'editor.toggle_cursor_blink', category: 'Editor', title: 'Bật/tắt chớp con trỏ', scope: 'editor' },
  { id: 'editor.set_cursor_shape', category: 'Editor', title: 'Chọn kiểu con trỏ', scope: 'editor' },
  { id: 'editor.toggle_current_line_highlight', category: 'Editor', title: 'Bật/tắt tô sáng dòng hiện tại', scope: 'editor' },
  { id: 'editor.toggle_selection_highlight', category: 'Editor', title: 'Bật/tắt tô sáng vùng chọn', scope: 'editor' },
  { id: 'editor.select_next_occurrence', category: 'Editor', title: 'Chọn lần xuất hiện tiếp theo', key: 'mod+d', scope: 'editor' },
  { id: 'editor.select_all_occurrences', category: 'Editor', title: 'Chọn tất cả lần xuất hiện', key: 'mod+alt+shift+a', scope: 'editor' },
  { id: 'editor.add_cursor_above', category: 'Editor', title: 'Thêm con trỏ phía trên', key: 'mod+alt+shift+arrowup', scope: 'editor' },
  { id: 'editor.add_cursor_below', category: 'Editor', title: 'Thêm con trỏ phía dưới', key: 'mod+alt+shift+arrowdown', scope: 'editor' },
  { id: 'editor.move_line_up', category: 'Editor', title: 'Di chuyển dòng lên', key: 'alt+arrowup', scope: 'editor' },
  { id: 'editor.move_line_down', category: 'Editor', title: 'Di chuyển dòng xuống', key: 'alt+arrowdown', scope: 'editor' },
  { id: 'editor.duplicate_line', category: 'Editor', title: 'Nhân đôi dòng', key: 'alt+shift+arrowdown', scope: 'editor' },
  { id: 'editor.copy_and_trim', category: 'Editor', title: 'Sao chép và cắt bỏ', key: 'mod+k c', scope: 'editor', vimAllow: true },
  { id: 'editor.toggle_comment', category: 'Editor', title: 'Bật/tắt chú thích', key: 'mod+/', scope: 'editor' },
  { id: 'editor.select_line_ending', category: 'Editor', title: 'Chọn kết thúc dòng', scope: 'editor' },
  { id: 'editor.indentation_selector', category: 'Editor', title: 'Chọn kiểu thụt lề (indent)', scope: 'editor' },
  { id: 'editor.select_language', category: 'Editor', title: 'Chọn ngôn ngữ', key: 'mod+k l', scope: 'editor', vimAllow: true },

  // --- Nhóm 9: Tìm kiếm & Thay thế ---
  { id: 'project_search.toggle', category: 'Bảng công cụ', title: 'Tìm và thay trong tệp', key: 'mod+shift+f', scope: 'global', vimAllow: true },
  { id: 'project_search.replace', category: 'Tìm kiếm', title: 'Tìm và thay thế trong toàn dự án', key: 'mod+shift+h', keywords: 'replace in files', scope: 'global', vimAllow: true },
  { id: 'graph_search.toggle', category: 'Bảng công cụ', title: 'Tìm trong đồ thị', key: 'mod+k g', scope: 'global', vimAllow: true },
  { id: 'search.toggle_case', category: 'Tìm kiếm', title: 'Bật/tắt phân biệt hoa thường', key: 'mod+alt+c', scope: 'search' },
  { id: 'search.toggle_whole_word', category: 'Tìm kiếm', title: 'Bật/tắt toàn từ', key: 'mod+alt+w', scope: 'search' },
  { id: 'search.toggle_regex', category: 'Tìm kiếm', title: 'Bật/tắt regex', key: 'mod+alt+shift+r', scope: 'search' },
  { id: 'search.toggle_replace', category: 'Tìm kiếm', title: 'Bật/tắt thay thế', key: 'mod+alt+shift+h', scope: 'search' },
  { id: 'search.toggle_filters', category: 'Tìm kiếm', title: 'Bật/tắt bộ lọc', key: 'mod+alt+f', scope: 'search' },
  { id: 'search.refresh', category: 'Tìm kiếm', title: 'Làm mới kết quả', key: 'mod+alt+g', scope: 'search' },
  { id: 'search.clear', category: 'Tìm kiếm', title: 'Xoá tìm kiếm', key: 'mod+alt+k', scope: 'search' },
  { id: 'search.collapse_all', category: 'Tìm kiếm', title: 'Thu gọn tất cả', key: 'mod+alt+shift+x', scope: 'search' },
  { id: 'search.open_in_editor', category: 'Tìm kiếm', title: 'Mở trong editor', key: 'mod+alt+shift+o', scope: 'search' },

  // --- Nhóm 10: Trợ lý AI Nex ---
  { id: 'agent.toggle', category: 'Trợ lý AI', title: 'Bật/tắt khung trợ lý', key: 'mod+l', scope: 'global' },
  { id: 'agent.ask_selection', category: 'Trợ lý AI', title: 'Hỏi Nex về vùng đang chọn', key: 'mod+shift+l', keywords: 'ask nex ai selection', scope: 'global' },

  // --- Nhóm 11: Git & Cộng tác LAN ---
  { id: 'git_panel.toggle', category: 'Git', title: 'Hiện Git panel', key: 'ctrl+shift+g', scope: 'global' },
  { id: 'git.branch_switch', category: 'Git', title: 'Chuyển / tạo nhánh Git', key: 'mod+k mod+g', keywords: 'branch checkout switch', scope: 'global', vimAllow: true },
  { id: 'git.open_file_diff', category: 'Git', title: 'Mở Diff của tệp đang mở', key: 'mod+k d', keywords: 'diff file', scope: 'global', vimAllow: true },
  { id: 'git.stage_file', category: 'Git', title: 'Stage tệp hiện tại', key: 'mod+k shift+f', keywords: 'git add stage', scope: 'global', vimAllow: true },
  { id: 'git.unstage_file', category: 'Git', title: 'Unstage tệp hiện tại', key: 'mod+k shift+u', keywords: 'git reset unstage', scope: 'global', vimAllow: true },
  { id: 'git.next_change', category: 'Git', title: 'Vùng thay đổi Git tiếp theo', key: 'alt+f5', keywords: 'next hunk diff', scope: 'editor', when: 'editorFocus || diffFocus' },
  { id: 'git.prev_change', category: 'Git', title: 'Vùng thay đổi Git trước đó', key: 'alt+shift+f5', keywords: 'previous hunk diff', scope: 'editor', when: 'editorFocus || diffFocus' },
  { id: 'git.blame', category: 'Git', title: 'Bật/tắt blame từng dòng', key: 'mod+k shift+b', scope: 'editor', vimAllow: true },
  { id: 'git.worktree', category: 'Git', title: 'Worktree', key: 'mod+k shift+g', scope: 'global', vimAllow: true },
  { id: 'git.copy_permalink', category: 'Git', title: 'Sao chép permalink tới dòng', scope: 'editor' },
  { id: 'git.open_permalink', category: 'Git', title: 'Mở permalink tới dòng', scope: 'editor' },
  { id: 'collab.share', category: 'Cộng tác', title: 'Chia sẻ tệp đang mở trong mạng LAN', key: 'mod+k shift+l', scope: 'global', vimAllow: true },
  { id: 'collab.join', category: 'Cộng tác', title: 'Tham gia phiên của máy khác', key: 'mod+k shift+j', scope: 'global', vimAllow: true },
  { id: 'collab.leave', category: 'Cộng tác', title: 'Rời / dừng phiên cộng tác', scope: 'global' },

  // --- Nhóm 12: Gỡ lỗi & Tác vụ ---
  { id: 'debug.toggle', category: 'Gỡ lỗi', title: 'Hiện bảng Gỡ lỗi', key: 'mod+shift+d', scope: 'global' },
  { id: 'debug.start', category: 'Gỡ lỗi', title: 'Bắt đầu / chạy tiếp', key: 'f5', scope: 'global', vimAllow: true },
  { id: 'debug.step_over', category: 'Gỡ lỗi', title: 'Bước qua', key: 'f10', scope: 'debug', vimAllow: true },
  { id: 'debug.step_into', category: 'Gỡ lỗi', title: 'Bước vào', key: 'f11', scope: 'debug', when: 'debugStopped', vimAllow: true },
  { id: 'debug.step_out', category: 'Gỡ lỗi', title: 'Bước ra', key: 'shift+f11', scope: 'debug', vimAllow: true },
  { id: 'debug.stop', category: 'Gỡ lỗi', title: 'Dừng gỡ lỗi', key: 'shift+f5', scope: 'debug', vimAllow: true },
  { id: 'debug.pause', category: 'Gỡ lỗi', title: 'Tạm dừng', key: 'f6', scope: 'debug', vimAllow: true },
  { id: 'debug.restart', category: 'Gỡ lỗi', title: 'Chạy lại phiên', key: 'mod+shift+f5', scope: 'debug', vimAllow: true },
  { id: 'debug.toggle_breakpoint', category: 'Gỡ lỗi', title: 'Bật/tắt điểm dừng', key: 'f9', scope: 'editor', vimAllow: true },
  { id: 'debug.edit_breakpoint', category: 'Gỡ lỗi', title: 'Sửa điểm dừng', key: 'shift+f9', scope: 'editor', vimAllow: true },
  { id: 'debug.clear_breakpoints', category: 'Gỡ lỗi', title: 'Xoá tất cả điểm dừng', scope: 'global' },
  { id: 'debug.focus_console', category: 'Gỡ lỗi', title: 'Focus vào Debug Console', key: 'mod+shift+y', keywords: 'debug console repl', scope: 'global' },
  { id: 'debug.send_snapshot', category: 'Gỡ lỗi', title: 'Gửi @debug.snapshot cho AI Nex', key: 'mod+k shift+d', keywords: 'debug snapshot nex', scope: 'global', when: 'debugStopped', vimAllow: true },
  { id: 'debug.open_traceback', category: 'Gỡ lỗi', title: 'Mở điều tra Traceback', key: 'mod+k shift+t', keywords: 'traceback stacktrace', scope: 'global', vimAllow: true },
  { id: 'debug.add_watch', category: 'Gỡ lỗi', title: 'Thêm vùng chọn vào Debug Watch', key: 'mod+k shift+v', keywords: 'watch expression', scope: 'editor', vimAllow: true },
  { id: 'task.spawn', category: 'Task', title: 'Chạy task', key: 'mod+shift+r', scope: 'global' },
  { id: 'task.rerun', category: 'Task', title: 'Chạy lại task gần nhất', key: 'mod+alt+r', scope: 'global', when: '!treeFocus' },

  // --- Nhóm 13: Terminal (17 lệnh 1 bước terminalSkipShell gồm 5 lệnh trên + 12 lệnh dưới) ---
  { id: 'terminal.toggle', category: 'Terminal', title: 'Bật/tắt terminal', key: 'ctrl+`', scope: 'global', terminalSkipShell: true },
  { id: 'terminal.new', category: 'Terminal', title: 'Terminal mới', key: 'ctrl+shift+`', scope: 'global', terminalSkipShell: true },
  { id: 'terminal.split_right', category: 'Terminal', title: 'Chia đôi Terminal sang phải', key: { win: 'mod+shift+d', mac: 'mod+d' }, scope: 'terminal', terminalSkipShell: true },
  { id: 'terminal.clear', category: 'Terminal', title: 'Xoá sạch màn hình Terminal', key: { win: 'mod+shift+k', mac: 'mod+k' }, scope: 'terminal', terminalSkipShell: true },
  { id: 'terminal.copy', category: 'Terminal', title: 'Sao chép trong Terminal', key: { win: 'mod+shift+c', mac: 'mod+c' }, scope: 'terminal', terminalSkipShell: true },
  { id: 'terminal.paste', category: 'Terminal', title: 'Dán vào Terminal', key: { win: 'mod+shift+v', mac: 'mod+v' }, scope: 'terminal', terminalSkipShell: true },
  { id: 'terminal.find', category: 'Terminal', title: 'Tìm kiếm trong Terminal', key: 'mod+f', scope: 'terminal', terminalSkipShell: true },
  { id: 'terminal.maximize', category: 'Terminal', title: 'Phóng to / khôi phục chiều cao Terminal', key: 'shift+escape', scope: 'terminal', terminalSkipShell: true },
  { id: 'terminal.next_tab', category: 'Terminal', title: 'Tab Terminal kế tiếp', key: { win: 'ctrl+pagedown', mac: 'mod+shift+]' }, scope: 'terminal', terminalSkipShell: true },
  { id: 'terminal.prev_tab', category: 'Terminal', title: 'Tab Terminal trước đó', key: { win: 'ctrl+pageup', mac: 'mod+shift+[' }, scope: 'terminal', terminalSkipShell: true },
  { id: 'terminal.close_tab', category: 'Terminal', title: 'Đóng tab Terminal hiện tại', key: { win: 'mod+shift+w', mac: 'mod+w' }, scope: 'terminal', terminalSkipShell: true },
  { id: 'terminal.zoom_in', category: 'Terminal', title: 'Phóng to cỡ chữ Terminal', key: 'mod+=', scope: 'terminal', terminalSkipShell: true },
  { id: 'terminal.zoom_out', category: 'Terminal', title: 'Thu nhỏ cỡ chữ Terminal', key: 'mod+-', scope: 'terminal', terminalSkipShell: true },
  { id: 'terminal.zoom_reset', category: 'Terminal', title: 'Đặt lại cỡ chữ Terminal', key: 'mod+0', scope: 'terminal', terminalSkipShell: true }
]

const handlers = new Map<string, (() => void)[]>()
const CHANGED = 'nexgraph:keybindings'
const CONTEXT_CHANGED = 'nexgraph:keycontext'

/** Cài đặt ẩn Không gian làm việc nhưng giữ buffer; không để lệnh của màn đã ẩn chạy. */
export const CommandsEnabled = createContext(true)

/** Gắn handler cho một lệnh; trả về hàm gỡ. Handler gắn sau cùng thắng. */
export function registerHandler(id: string, fn: () => void): () => void {
  const added = !handlers.has(id)
  handlers.set(id, [...(handlers.get(id) ?? []), fn])
  if (added) window.dispatchEvent(new Event(CHANGED))
  return () => {
    const rest = (handlers.get(id) ?? []).filter((item) => item !== fn)
    if (rest.length) handlers.set(id, rest)
    else { handlers.delete(id); window.dispatchEvent(new Event(CHANGED)) }
  }
}

/** Gắn handler cho lệnh khi component còn mount. */
export function useCommand(id: string, run: () => void, enabled = true): void {
  const latest = useRef(run)
  latest.current = run
  const scoped = useContext(CommandsEnabled)
  useEffect(() => (enabled && scoped ? registerHandler(id, () => latest.current()) : undefined), [id, enabled, scoped])
}

/** Thêm lệnh của extension (bỏ id trùng); trang Phím tắt và bảng lệnh thấy ngay. */
export function addCommands(defs: readonly CommandDef[]): void {
  for (const def of defs) if (!COMMANDS.some((c) => c.id === def.id)) COMMANDS.push(def)
  notifyKeymap()
}
export function removeCommands(prefix: string): void {
  for (let i = COMMANDS.length - 1; i >= 0; i--) if (COMMANDS[i].id.startsWith(prefix)) COMMANDS.splice(i, 1)
  notifyKeymap()
}

export function runCommand(id: string): boolean {
  const fn = handlers.get(id)?.at(-1)
  if (!fn) return false
  fn()
  return true
}

/** Lệnh đang chạy được ở màn hiện tại. */
export const availableCommands = (): CommandDef[] => COMMANDS.filter((command) => handlers.has(command.id))

// --- Trạng thái ngữ cảnh runtime & chuyển tiếp 6 hợp âm lõi Monaco ---
const DEFAULT_RUNTIME_CONTEXT: RuntimeKeyContext = {
  activeView: null,
  activeFileKind: null,
  debugStatus: 'idle',
  agentBusy: false,
  hasPendingApproval: false,
  vimMode: false,
  vimInsert: false,
  splitOpen: false,
  canPinReport: false
}

let runtimeContext: RuntimeKeyContext = { ...DEFAULT_RUNTIME_CONTEXT }

export function setActiveContext(patch: Partial<RuntimeKeyContext>): void {
  const next: RuntimeKeyContext = {
    activeView: patch.activeView !== undefined ? patch.activeView : runtimeContext.activeView,
    activeFileKind: patch.activeFileKind !== undefined ? patch.activeFileKind : runtimeContext.activeFileKind,
    debugStatus: patch.debugStatus !== undefined ? patch.debugStatus : runtimeContext.debugStatus,
    agentBusy: patch.agentBusy !== undefined ? patch.agentBusy : runtimeContext.agentBusy,
    hasPendingApproval: patch.hasPendingApproval !== undefined ? patch.hasPendingApproval : runtimeContext.hasPendingApproval,
    vimMode: patch.vimMode !== undefined ? patch.vimMode : runtimeContext.vimMode,
    vimInsert: patch.vimInsert !== undefined ? patch.vimInsert : runtimeContext.vimInsert,
    splitOpen: patch.splitOpen !== undefined ? patch.splitOpen : runtimeContext.splitOpen,
    canPinReport: patch.canPinReport !== undefined ? patch.canPinReport : runtimeContext.canPinReport
  }
  const changed =
    next.activeView !== runtimeContext.activeView ||
    next.activeFileKind !== runtimeContext.activeFileKind ||
    next.debugStatus !== runtimeContext.debugStatus ||
    next.agentBusy !== runtimeContext.agentBusy ||
    next.hasPendingApproval !== runtimeContext.hasPendingApproval ||
    next.vimMode !== runtimeContext.vimMode ||
    next.vimInsert !== runtimeContext.vimInsert ||
    next.splitOpen !== runtimeContext.splitOpen ||
    next.canPinReport !== runtimeContext.canPinReport
  if (!changed) return
  runtimeContext = next
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CONTEXT_CHANGED))
}

export function getActiveContext(): RuntimeKeyContext {
  return { ...runtimeContext }
}

export function resetActiveContext(): void {
  runtimeContext = { ...DEFAULT_RUNTIME_CONTEXT }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CONTEXT_CHANGED))
}

const subscribeContext = (notify: () => void) => {
  window.addEventListener(CONTEXT_CHANGED, notify)
  return () => window.removeEventListener(CONTEXT_CHANGED, notify)
}

export const useActiveContext = (): RuntimeKeyContext => useSyncExternalStore(subscribeContext, () => runtimeContext)

/** 6 hợp âm lõi Monaco (Mod+K Mod+0/J/C/U/F/I) được chừa trống và chuyển tiếp khi editorFocus. */
export const MONACO_CHORD_STEP2: ReadonlySet<string> = new Set(['mod+0', 'mod+j', 'mod+c', 'mod+u', 'mod+f', 'mod+i'])

type MonacoChordPassthrough = (step2: string) => boolean
let monacoChordPassthrough: MonacoChordPassthrough | null = null

export function registerMonacoChordPassthrough(fn: MonacoChordPassthrough | null): () => void {
  monacoChordPassthrough = fn
  return () => {
    if (monacoChordPassthrough === fn) monacoChordPassthrough = null
  }
}

const CANVAS_VIEWS = new Set(['graph', 'map', 'arch', 'c4', 'database', 'screens', 'flows', 'pages'])

function hasVisibleOpenDialog(): boolean {
  if (typeof document === 'undefined') return false
  const dialogs = document.querySelectorAll('[role="dialog"], [role="alertdialog"], dialog[open]')
  for (const el of dialogs) {
    if (!el.hasAttribute('hidden') && !el.closest('[hidden]')) return true
  }
  return false
}

/** Tính KeyContext kết hợp DOM target hiện tại và RuntimeKeyContext. */
export function resolveKeyContext(target: EventTarget | null): KeyContext {
  const element = target instanceof Element ? target : null
  const inDomEditor = !!element?.closest('.monaco-editor, [data-shortcut-scope="editor"]')
  const terminalFocus = !!element?.closest('.terminal-panel')
  const inTerminalView = !!element?.closest('.terminal-view')
  const diffFocus = !!element?.closest('.git-diff, [data-shortcut-scope="diff"]')
  const treeFocus = !!element?.closest('[role="tree"], .tree-view, [data-shortcut-scope="tree"]')
  const searchFocus = !!element?.closest('.project-search, [data-shortcut-scope="search"]')
  const agentFocus = !!element?.closest('.agent-panel, [data-shortcut-scope="agent"]')
  const inDomImage = !!element?.closest('.image-viewer, [data-shortcut-scope="image"]')
  const inDomCanvas = !!element?.closest('[data-shortcut-scope="canvas"], .react-flow, .sigma-container, .canvas-view, .atlas-canvas, .erd-canvas, .view-shell-canvas')
  const inDomViewShell = !!element?.closest('.view-shell, [data-shortcut-scope="view"]')
  const dialogOpen = !!element?.closest('[role="dialog"], [role="alertdialog"], dialog[open]') || hasVisibleOpenDialog()
  const inputFocus = !!element?.closest('input, textarea, select, [contenteditable="true"], [contenteditable=""]') && !inDomEditor && !inTerminalView

  const otherRegionFocus = inDomEditor || terminalFocus || treeFocus || searchFocus || agentFocus || diffFocus
  const imageFocus = inDomImage || (!otherRegionFocus && !inDomCanvas && runtimeContext.activeFileKind === 'image')
  const canvasFocus = inDomCanvas || (!otherRegionFocus && !imageFocus && CANVAS_VIEWS.has(runtimeContext.activeView ?? ''))
  const viewShellFocus = inDomViewShell || (!inDomEditor && !terminalFocus && !!runtimeContext.activeView)

  return {
    ...runtimeContext,
    inputFocus,
    editorFocus: inDomEditor,
    diffFocus,
    terminalFocus,
    treeFocus,
    searchFocus,
    agentFocus,
    canvasFocus,
    imageFocus,
    viewShellFocus,
    dialogOpen,
    markdownTab: runtimeContext.activeFileKind === 'markdown',
    csvTab: runtimeContext.activeFileKind === 'csv',
    svgTab: runtimeContext.activeFileKind === 'svg',
    debugStopped: runtimeContext.debugStatus === 'stopped',
    debugNotStopped: runtimeContext.debugStatus !== 'stopped',
    fileTabActive: runtimeContext.activeFileKind !== null
  }
}

/** Đánh giá biểu thức `when` (hỗ trợ `!`, `&&`, `||`) trên KeyContext mà không dùng eval. */
export function evalWhen(expr: string, ctx: KeyContext): boolean {
  const orParts = expr.split('||').map((part) => part.trim()).filter(Boolean)
  if (!orParts.length) return true
  return orParts.some((branch) => {
    const andParts = branch.split('&&').map((atom) => atom.trim()).filter(Boolean)
    return andParts.every((raw) => {
      const negated = raw.startsWith('!')
      const key = (negated ? raw.slice(1) : raw).trim() as keyof KeyContext
      const value = Boolean(ctx[key])
      return negated ? !value : value
    })
  })
}

// --- Phím tắt: ba lớp mặc định < base keymap < người dùng. Lớp người dùng chỉ lưu phần khác lớp dưới ("" = bỏ phím). ---
const STORE = 'nexgraph.keybindings'
const BASE_STORE = 'nexgraph.keymap.base'

function readOverridesFromStorage(): Record<string, string> {
  try {
    const parsed: unknown = JSON.parse(localStorage.getItem(STORE) ?? '{}')
    return parsed && typeof parsed === 'object' ? Object.fromEntries(Object.entries(parsed).filter(([, v]) => typeof v === 'string')) : {}
  } catch {
    return {}
  }
}

function readBaseIdFromStorage(): BaseKeymapId {
  try {
    const id = localStorage.getItem(BASE_STORE)
    return id !== null && Object.hasOwn(BASE_KEYMAPS, id) ? (id as BaseKeymapId) : 'default'
  } catch {
    return 'default'
  }
}

let overrides: Record<string, string> = readOverridesFromStorage()
let baseId: BaseKeymapId = readBaseIdFromStorage()

export const IS_MAC = typeof navigator !== 'undefined' && /Mac|iPhone|iPad/.test(navigator.platform)
let platformOverride: boolean | null = null

export function isMacPlatform(): boolean {
  return platformOverride ?? IS_MAC
}

/** Ghi đè nền tảng cho test (null = trở về phát hiện tự động). */
export function setPlatformOverrideForTest(isMac: boolean | null): void {
  platformOverride = isMac
  notifyKeymap()
}

// Ngoài macOS phím Ctrl chính là "mod": phím mặc định viết "ctrl+…" (như ctrl+` hay ctrl+tab) phải khớp với lần nhấn đã chuẩn hoá thành "mod+…".
// ⌃⌘X của macOS (base keymap VS Code) tương ứng Ctrl+Alt+X.
const forPlatform = (key: string, mac = isMacPlatform()): string =>
  mac ? key : key.replace(/\bmod\+ctrl\+/g, 'mod+alt+').replace(/\bctrl\+/g, 'mod+')

/** Giải PlatformKeySpec về chuỗi chuẩn hóa theo nền tảng đích. */
export function resolvePlatformKey(spec: PlatformKeySpec | undefined, mac = isMacPlatform()): string {
  if (!spec) return ''
  if (typeof spec === 'string') return forPlatform(spec, mac)
  return forPlatform(mac ? spec.mac : spec.win, mac)
}

const EXCLUSIVE_FILE_SCOPES = new Set<CommandScope>(['markdown', 'csv', 'svg'])
const EXCLUSIVE_REGION_SCOPES = new Set<CommandScope>(['editor', 'diff', 'terminal', 'tree', 'search', 'agent', 'canvas', 'image'])

/** Kiểm tra hai định nghĩa lệnh có thể đồng thời hoạt động trong cùng ngữ cảnh (nên không được trùng phím hay va chạm tiền tố chord). */
export function scopesConflict(a: CommandDef, b: CommandDef): boolean {
  if (a.id === b.id) return false
  const scopeA = a.scope ?? 'global'
  const scopeB = b.scope ?? 'global'

  // Điều kiện when loại trừ tuyệt đối (vd Windows F11: debugStopped vs debugNotStopped).
  if ((a.when === 'debugStopped' && b.when === 'debugNotStopped') || (a.when === 'debugNotStopped' && b.when === 'debugStopped')) return false
  if ((a.when === '!treeFocus' && scopeB === 'tree') || (b.when === '!treeFocus' && scopeA === 'tree')) return false

  // Terminal chỉ giao với Terminal hoặc lệnh terminalSkipShell.
  if (scopeA === 'terminal' || scopeB === 'terminal') {
    if (scopeA === 'terminal' && scopeB === 'terminal') return true
    const other = scopeA === 'terminal' ? b : a
    return other.terminalSkipShell === true
  }

  // Các loại tệp xem trước loại trừ nhau (markdown / csv / svg).
  if (EXCLUSIVE_FILE_SCOPES.has(scopeA) && EXCLUSIVE_FILE_SCOPES.has(scopeB)) return scopeA === scopeB

  // Các vùng giao diện rời nhau (editor / image / canvas / tree / search / agent / diff).
  if (EXCLUSIVE_REGION_SCOPES.has(scopeA) && EXCLUSIVE_REGION_SCOPES.has(scopeB)) return scopeA === scopeB

  // Global contextualFallback (vd app.zoom_in/out/reset) nhường cho scope cụ thể (image/canvas/terminal hoặc editor với when=editorFocus).
  if (a.contextualFallback && (scopeB !== 'global' && (scopeB !== 'editor' || b.when === 'editorFocus'))) return false
  if (b.contextualFallback && (scopeA !== 'global' && (scopeA !== 'editor' || a.when === 'editorFocus'))) return false

  return true
}

const commandById = (id: string): CommandDef | undefined => COMMANDS.find((c) => c.id === id)
const scopesConflictById = (aId: string, bId: string): boolean => {
  const a = commandById(aId)
  const b = commandById(bId)
  if (!a || !b) return true
  return scopesConflict(a, b)
}

export type KeySource = 'default' | 'base' | 'user'
export type KeyEntry = { key: string; source: KeySource }

/**
 * Gộp ba lớp phím theo ưu tiên người dùng > base > mặc định.
 * Một phím chỉ thuộc một lệnh trong các scope giao nhau (`canConflict`):
 * lớp trên đặt phím nào thì lệnh giao scope của lớp dưới đang giữ đúng phím đó bị bỏ phím.
 */
export function layerKeymap(
  defaults: Record<string, string>,
  base: Record<string, string>,
  user: Record<string, string>,
  canConflict: (aId: string, bId: string) => boolean = () => true
): Map<string, KeyEntry> {
  const keymap = new Map<string, KeyEntry>(Object.entries(defaults).map(([id, key]) => [id, { key, source: 'default' }]))
  for (const [layer, source] of [[base, 'base'], [user, 'user']] as const) {
    const incoming = Object.entries(layer).filter(([id, key]) => key && keymap.has(id))
    for (const [id, entry] of keymap) {
      if (!Object.hasOwn(layer, id) && entry.key && incoming.some(([inId, inKey]) => inKey === entry.key && canConflict(id, inId))) {
        keymap.set(id, { key: '', source })
      }
    }
    for (const [id, key] of Object.entries(layer)) if (keymap.has(id)) keymap.set(id, { key, source })
  }
  return keymap
}

const resolve = (user: Record<string, string>, mac = isMacPlatform()) => layerKeymap(
  Object.fromEntries(COMMANDS.map((command) => [command.id, resolvePlatformKey(command.key, mac)])),
  Object.fromEntries(Object.entries(BASE_KEYMAPS[baseId].keys).map(([id, key]) => [id, resolvePlatformKey(key, mac)])),
  user,
  scopesConflictById
)

// Bản gộp được nhớ lại; bỏ đi mỗi khi phím, base keymap, nền tảng hoặc danh sách lệnh đổi.
let resolved: Map<string, KeyEntry> | null = null
const keymap = () => (resolved ??= resolve(overrides))
export const bindingFor = (id: string): string => keymap().get(id)?.key ?? ''
/** Lớp nào quyết định phím hiện tại của lệnh (lệnh bị lớp trên lấy mất phím cũng tính cho lớp đó). */
export const bindingSource = (id: string): KeySource => keymap().get(id)?.source ?? 'default'
export const isCustomBinding = (id: string): boolean => Object.hasOwn(overrides, id)

/** Trả toàn bộ bảng ánh xạ commandId → key đang có hiệu lực (dùng để đồng bộ Electron Native Menu). */
export function getResolvedBindings(): Record<string, string> {
  const out: Record<string, string> = {}
  for (const [id, entry] of keymap()) {
    if (entry.key) out[id] = entry.key
  }
  return out
}

/** Đăng ký lắng nghe mỗi khi bảng phím, base keymap hoặc danh sách lệnh thay đổi. */
export function onKeymapChange(cb: () => void): () => void {
  window.addEventListener(CHANGED, cb)
  return () => window.removeEventListener(CHANGED, cb)
}

const STROKE_PATTERN = /^(?:mod\+)?(?:ctrl\+)?(?:alt\+)?(?:shift\+)?[^+ ]+$/
const FKEY_PATTERN = /^f(?:[1-9]|1[0-2])$/

function isPlainSingleKey(stroke: string): boolean {
  if (stroke.includes(' ')) return false
  const parts = stroke.split('+')
  const baseKey = parts[parts.length - 1]
  if (FKEY_PATTERN.test(baseKey)) return false
  return !parts.includes('mod') && !parts.includes('ctrl') && !parts.includes('alt')
}

export interface BindingValidation {
  ok: boolean
  errorCode?: 'single_key_global' | 'chord_prefix_conflict' | 'invalid_format'
  error?: string
  /** Danh sách ID lệnh khác giao scope đang giữ cùng phím (sẽ bị gỡ phím nếu lưu). */
  conflicts: string[]
  /** Danh sách ID lệnh gây xung đột tiền tố hợp âm. */
  chordConflicts: string[]
}

/** Kiểm tra tính hợp lệ trước khi gán phím trong KeymapEditor: cấm phím đơn cho lệnh global, cấm va chạm chord-prefix và báo lệnh bị ghi đè. */
export function validateBinding(id: string, key: string): BindingValidation {
  if (key === '') return { ok: true, conflicts: [], chordConflicts: [] }
  const strokes = key.split(' ')
  if (strokes.length === 0 || strokes.length > 2 || strokes.some((s) => !STROKE_PATTERN.test(s))) {
    return { ok: false, errorCode: 'invalid_format', error: 'Định dạng tổ hợp phím không hợp lệ.', conflicts: [], chordConflicts: [] }
  }
  const target = commandById(id)
  const targetScope = target?.scope ?? 'global'
  if (targetScope === 'global' && strokes.length === 1 && isPlainSingleKey(strokes[0])) {
    return {
      ok: false,
      errorCode: 'single_key_global',
      error: 'Lệnh toàn cục cần ít nhất một phím bổ trợ (Ctrl/⌘/Alt) hoặc phím chức năng F1–F12.',
      conflicts: [],
      chordConflicts: []
    }
  }

  const conflicts: string[] = []
  const chordConflicts: string[] = []
  for (const other of COMMANDS) {
    if (other.id === id) continue
    if (target && !scopesConflict(other, target)) continue
    const otherKey = bindingFor(other.id)
    if (!otherKey) continue
    if (otherKey === key) {
      conflicts.push(other.id)
      continue
    }
    if (strokes.length === 1 && otherKey.startsWith(`${key} `)) {
      chordConflicts.push(other.id)
    } else if (strokes.length === 2 && otherKey === strokes[0]) {
      chordConflicts.push(other.id)
    }
  }
  if (chordConflicts.length > 0) {
    return {
      ok: false,
      errorCode: 'chord_prefix_conflict',
      error: 'Tổ hợp phím va chạm tiền tố hợp âm với lệnh khác.',
      conflicts,
      chordConflicts
    }
  }
  return { ok: true, conflicts, chordConflicts: [] }
}

/**
 * key = null: về phím của base/mặc định.
 * key = '': gỡ phím thật (unbind), không fallback về mặc định.
 * Một phím chỉ thuộc một lệnh trong các scope giao nhau: lệnh khác đang giữ phím đó bị bỏ phím.
 */
export function setBinding(id: string, key: string | null): void {
  const next = { ...overrides }
  if (key === null) {
    delete next[id]
  } else if (key === '') {
    next[id] = ''
  } else {
    const target = commandById(id)
    for (const command of COMMANDS) {
      if (command.id !== id && bindingFor(command.id) === key && (!target || scopesConflict(command, target))) {
        next[command.id] = ''
      }
    }
    next[id] = key
  }
  const lower = resolve({})
  for (const command of COMMANDS) {
    if (Object.hasOwn(next, command.id) && next[command.id] === lower.get(command.id)?.key) delete next[command.id]
  }
  overrides = next
  resolved = null
  try { localStorage.setItem(STORE, JSON.stringify(next)) } catch { /* bộ nhớ đầy: vẫn áp dụng trong phiên */ }
  window.dispatchEvent(new Event(CHANGED))
}

/** Đổi base keymap: áp ngay cho bảng phím, bảng lệnh và bộ phân phối phím; phím người dùng đã sửa vẫn thắng. */
export function setBaseKeymap(id: BaseKeymapId): void {
  baseId = id
  try { localStorage.setItem(BASE_STORE, id) } catch { /* bộ nhớ đầy: vẫn áp dụng trong phiên */ }
  notifyKeymap()
}

const subscribe = (notify: () => void) => {
  window.addEventListener(CHANGED, notify)
  return () => window.removeEventListener(CHANGED, notify)
}
/** Re-render khi phím tắt, base keymap hoặc danh sách lệnh đổi; trả về bảng ghi đè hiện tại (đổi tham chiếu mỗi lần đổi). */
export const useKeybindings = (): Record<string, string> => useSyncExternalStore(subscribe, () => overrides)
export const useBaseKeymap = (): BaseKeymapId => useSyncExternalStore(subscribe, () => baseId)
/** Lệnh có handler ở màn hiện tại: mục global của thanh trạng thái biến mất khi rời màn. */
export function useCommandAvailable(id: string): boolean {
  return useSyncExternalStore(subscribe, () => handlers.has(id))
}
// Danh sách lệnh, base keymap hoặc nền tảng đổi: bỏ bản gộp đã nhớ và đổi tham chiếu bảng ghi đè để useKeybindings vẽ lại.
function notifyKeymap() {
  resolved = null
  overrides = { ...overrides }
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CHANGED))
}

// Đồng bộ đa cửa sổ qua sự kiện `storage`.
if (typeof window !== 'undefined') {
  window.addEventListener('storage', (event: StorageEvent) => {
    if (event.key !== STORE && event.key !== BASE_STORE && event.key !== null) return
    if (event.key === STORE || event.key === null) overrides = readOverridesFromStorage()
    if (event.key === BASE_STORE || event.key === null) baseId = readBaseIdFromStorage()
    notifyKeymap()
  })
}

const MODIFIERS: Record<string, true> = { Meta: true, Control: true, Alt: true, Shift: true }
const MODIFIER_CODES: Record<string, true> = {
  MetaLeft: true, MetaRight: true, ControlLeft: true, ControlRight: true,
  AltLeft: true, AltRight: true, ShiftLeft: true, ShiftRight: true
}

// Phím ký hiệu đọc theo code để Shift, Option (macOS) và bộ gõ Telex/VNI không đổi ký tự.
const SYMBOL_CODE: Record<string, string> = {
  Backquote: '`', Backslash: '\\', Comma: ',', Period: '.', Slash: '/', Minus: '-',
  Equal: '=', BracketLeft: '[', BracketRight: ']', Semicolon: ';', Quote: "'"
}

const SPECIAL_CODE: Record<string, string> = {
  Space: 'space',
  Enter: 'enter',
  NumpadEnter: 'enter',
  Escape: 'escape',
  Backspace: 'backspace',
  Delete: 'delete',
  Tab: 'tab',
  ArrowUp: 'arrowup',
  ArrowDown: 'arrowdown',
  ArrowLeft: 'arrowleft',
  ArrowRight: 'arrowright',
  PageUp: 'pageup',
  PageDown: 'pagedown',
  Home: 'home',
  End: 'end',
  NumpadAdd: '=',
  NumpadSubtract: '-'
}

/** Một lần nhấn → "mod+shift+p"; null nếu chỉ là phím bổ trợ. Dùng code cho chữ/số/ký hiệu để Option (macOS), Shift và Telex/VNI không làm đổi phím. */
export function eventToStroke(event: Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>): string | null {
  if (MODIFIERS[event.key] || (event.code && MODIFIER_CODES[event.code])) return null
  const code = /^(?:Key([A-Z])|Digit(\d)|Numpad(\d)|F(\d{1,2}))$/.exec(event.code ?? '')
  let key: string
  if (code) {
    key = code[4] ? `f${code[4]}` : (code[1] ?? code[2] ?? code[3]).toLowerCase()
  } else if (event.code && SYMBOL_CODE[event.code]) {
    key = SYMBOL_CODE[event.code]
  } else if (event.code && SPECIAL_CODE[event.code]) {
    key = SPECIAL_CODE[event.code]
  } else {
    key = event.key === ' ' ? 'space' : event.key.toLowerCase()
  }
  const mac = isMacPlatform()
  const parts: string[] = []
  if (mac ? event.metaKey : event.ctrlKey) parts.push('mod')
  if (mac && event.ctrlKey) parts.push('ctrl')
  if (event.altKey) parts.push('alt')
  if (event.shiftKey) parts.push('shift')
  parts.push(key)
  return parts.join('+')
}

const MAC_GLYPH: Record<string, string> = {
  mod: '⌘',
  ctrl: '⌃',
  alt: '⌥',
  shift: '⇧',
  enter: '↩',
  escape: '⎋',
  backspace: '⌫',
  delete: '⌦',
  tab: '⇥',
  space: '␣',
  arrowup: '↑',
  arrowdown: '↓',
  arrowleft: '←',
  arrowright: '→',
  pageup: 'PgUp',
  pagedown: 'PgDn',
  home: 'Home',
  end: 'End'
}

const PC_NAME: Record<string, string> = {
  mod: 'Ctrl',
  ctrl: 'Ctrl',
  alt: 'Alt',
  shift: 'Shift',
  enter: 'Enter',
  escape: 'Esc',
  backspace: 'Backspace',
  delete: 'Delete',
  tab: 'Tab',
  space: 'Space',
  arrowup: '↑',
  arrowdown: '↓',
  arrowleft: '←',
  arrowright: '→',
  pageup: 'PageUp',
  pagedown: 'PageDown',
  home: 'Home',
  end: 'End'
}

/** "mod+shift+p" → "⌘⇧P" (macOS) hoặc "Ctrl+Shift+P"; hợp âm nối bằng dấu cách. */
export function formatKey(key: string, mac = isMacPlatform()): string {
  return key.split(' ').filter(Boolean).map((stroke) => {
    const rawParts = stroke.split('+').filter(Boolean)
    const mapped = rawParts.map((part) => {
      const known = (mac ? MAC_GLYPH : PC_NAME)[part]
      return known ?? (part.length === 1 ? part.toUpperCase() : part[0].toUpperCase() + part.slice(1))
    })
    // Loại bỏ phím bổ trợ trùng sau khi ánh xạ nền tảng (vd mod+ctrl+i -> Ctrl+I thay vì Ctrl+Ctrl+I).
    const seenMods = new Set<string>()
    const deduped = mapped.filter((part, idx) => {
      if (idx === mapped.length - 1) return true
      if (seenMods.has(part)) return false
      seenMods.add(part)
      return true
    })
    return deduped.join(mac ? '' : '+')
  }).join(' ')
}

/** Trả chuỗi phím tắt đã định dạng cho tooltip/UI, hoặc '' nếu lệnh đã bị gỡ phím (không fallback về mặc định cũ). */
export function shortcutHint(id: string, mac = isMacPlatform()): string {
  const key = bindingFor(id)
  return key ? formatKey(key, mac) : ''
}

function isScopeEligible(command: CommandDef, ctx: KeyContext): boolean {
  if (command.when && !evalWhen(command.when, ctx)) return false
  const scope = command.scope ?? 'global'
  switch (scope) {
    case 'global':
      return true
    case 'editor':
      return !ctx.dialogOpen && !ctx.inputFocus && !ctx.treeFocus && !ctx.terminalFocus
    case 'diff':
      return ctx.diffFocus && !ctx.dialogOpen && !ctx.inputFocus && !ctx.terminalFocus
    case 'terminal':
      return ctx.terminalFocus
    case 'tree':
      return ctx.treeFocus && !ctx.inputFocus && !ctx.dialogOpen
    case 'search':
      return !ctx.treeFocus && !ctx.terminalFocus && !ctx.dialogOpen && (ctx.searchFocus || !ctx.inputFocus)
    case 'agent':
      return ctx.agentFocus && !ctx.dialogOpen
    case 'canvas':
      return ctx.canvasFocus && !ctx.dialogOpen && !ctx.terminalFocus && !ctx.editorFocus
    case 'view':
      return ctx.viewShellFocus && !ctx.dialogOpen && !ctx.terminalFocus
    case 'image':
      return ctx.imageFocus && !ctx.dialogOpen && !ctx.terminalFocus && !ctx.editorFocus
    case 'markdown':
      return !ctx.terminalFocus && !ctx.dialogOpen && (ctx.markdownTab || ctx.activeFileKind === null)
    case 'csv':
      return !ctx.terminalFocus && !ctx.dialogOpen && (ctx.csvTab || ctx.activeFileKind === null)
    case 'svg':
      return !ctx.terminalFocus && !ctx.dialogOpen && (ctx.svgTab || ctx.activeFileKind === null)
    case 'debug':
      return !ctx.terminalFocus && !ctx.dialogOpen
    case 'dialog':
      return ctx.dialogOpen
  }
}

function scopePriority(command: CommandDef, ctx: KeyContext): number {
  const scope = command.scope ?? 'global'
  if (scope === 'terminal' && ctx.terminalFocus) return 100
  if (scope === 'tree' && ctx.treeFocus) return 95
  if (scope === 'dialog' && ctx.dialogOpen) return 90
  if (scope === 'search' && ctx.searchFocus) return 85
  if (scope === 'agent' && ctx.agentFocus) return 85
  if (scope === 'diff' && ctx.diffFocus) return 85
  if (scope === 'image' && ctx.imageFocus) return 85
  if (scope === 'editor' && ctx.editorFocus) return 85
  if (scope === 'canvas' && ctx.canvasFocus) return 80
  if (scope === 'markdown' && ctx.markdownTab) return 75
  if (scope === 'csv' && ctx.csvTab) return 75
  if (scope === 'svg' && ctx.svgTab) return 75
  if (scope === 'debug' && ctx.debugStopped) return 70
  if (scope === 'view' && ctx.viewShellFocus) return 60
  if (command.when) return 40
  if (scope !== 'global') return 30
  return 10
}

function isVimAllowed(command: CommandDef): boolean {
  if (command.vimAllow) return true
  return bindingFor(command.id).startsWith('mod+k ')
}

function pickBestCommand(matches: CommandDef[], ctx: KeyContext): CommandDef {
  let best = matches[0]
  let bestScore = scopePriority(best, ctx)
  for (let i = 1; i < matches.length; i++) {
    const score = scopePriority(matches[i], ctx)
    if (score > bestScore) {
      best = matches[i]
      bestScore = score
    }
  }
  return best
}

/**
 * Bộ phân phối phím toàn cục (pha capture để đi trước Monaco).
 * - Tôn trọng danh sách trắng 17 lệnh `terminalSkipShell` trong Terminal (không mở chord mod+k).
 * - Tôn trọng `vimAllow` khi `editorFocus && vimMode && !vimInsert`.
 * - Chặn phím đơn không modifier khi `inputFocus || editorFocus || terminalFocus || dialogOpen`.
 * - Chuyển tiếp 6 hợp âm lõi Monaco (`Mod+K Mod+0/J/C/U/F/I`) khi `editorFocus`.
 * - Ưu tiên Specific Scope > Contextual > Global.
 */
export function installKeymap(target: Window = window): () => void {
  let pending: { stroke: string; at: number } | null = null
  const onKey = (event: KeyboardEvent) => {
    if (event.defaultPrevented) return
    const element = event.target instanceof Element ? event.target : null
    if (element?.closest('[data-keymap-recorder]')) {
      pending = null
      return
    }
    const stroke = eventToStroke(event)
    if (!stroke) return

    const ctx = resolveKeyContext(event.target)

    // 1. Bảo vệ Terminal TTY: chỉ 17 lệnh terminalSkipShell 1 bước được vượt xterm; không bao giờ mở chord mod+k.
    if (ctx.terminalFocus) {
      pending = null
      const liveTerm = COMMANDS.filter((cmd) => handlers.has(cmd.id) && cmd.terminalSkipShell === true && isScopeEligible(cmd, ctx))
      const matches = liveTerm.filter((cmd) => bindingFor(cmd.id) === stroke)
      if (matches.length > 0) {
        event.preventDefault()
        event.stopPropagation()
        runCommand(pickBestCommand(matches, ctx).id)
      }
      return
    }

    const prevPending = pending
    const isChordStep2 = !!(prevPending && Date.now() - prevPending.at < 1500)
    const sequence = isChordStep2 ? `${prevPending.stroke} ${stroke}` : stroke
    pending = null

    // 2. Bảo vệ monaco-vim ở Normal/Visual mode: chỉ lệnh vimAllow hoặc hợp âm Mod+K ... được đi qua.
    if (ctx.editorFocus && ctx.vimMode && !ctx.vimInsert) {
      const liveVim = COMMANDS.filter((cmd) => handlers.has(cmd.id) && isVimAllowed(cmd) && isScopeEligible(cmd, ctx))
      const matches = liveVim.filter((cmd) => bindingFor(cmd.id) === sequence)
      if (matches.length > 0) {
        event.preventDefault()
        event.stopPropagation()
        runCommand(pickBestCommand(matches, ctx).id)
        return
      }
      if (isChordStep2 && prevPending.stroke === 'mod+k' && MONACO_CHORD_STEP2.has(stroke) && monacoChordPassthrough?.(stroke)) {
        event.preventDefault()
        event.stopPropagation()
        return
      }
      if (!isChordStep2 && (liveVim.some((cmd) => bindingFor(cmd.id).startsWith(`${sequence} `)) || (sequence === 'mod+k' && !!monacoChordPassthrough))) {
        event.preventDefault()
        event.stopPropagation()
        pending = { stroke, at: Date.now() }
      }
      return
    }

    // 3. Single-Key Guard: chặn phím đơn không modifier khi đang nhập liệu / soạn mã / hộp thoại mở.
    if (!isChordStep2 && isPlainSingleKey(stroke) && (ctx.inputFocus || ctx.editorFocus || ctx.dialogOpen)) {
      return
    }

    // 4. Điều phối chung theo độ ưu tiên Specific Scope > Contextual > Global.
    const live = COMMANDS.filter((cmd) => handlers.has(cmd.id) && isScopeEligible(cmd, ctx))
    const matches = live.filter((cmd) => bindingFor(cmd.id) === sequence)
    if (matches.length > 0) {
      event.preventDefault()
      event.stopPropagation()
      runCommand(pickBestCommand(matches, ctx).id)
      return
    }

    // 5. Chuyển tiếp 6 hợp âm lõi Monaco khi đang ở Editor.
    if (isChordStep2 && prevPending.stroke === 'mod+k' && ctx.editorFocus && MONACO_CHORD_STEP2.has(stroke) && monacoChordPassthrough?.(stroke)) {
      event.preventDefault()
      event.stopPropagation()
      return
    }

    // 6. Bắt đầu bước 1 của hợp âm 2 bước.
    if (!isChordStep2 && (live.some((cmd) => bindingFor(cmd.id).startsWith(`${sequence} `)) || (sequence === 'mod+k' && ctx.editorFocus && !!monacoChordPassthrough))) {
      event.preventDefault()
      event.stopPropagation()
      pending = { stroke, at: Date.now() }
    }
  }
  target.addEventListener('keydown', onKey, true)
  return () => target.removeEventListener('keydown', onKey, true)
}
