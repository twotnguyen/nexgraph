import { tr } from '../../i18n/strings'

/** Phím tắt có thể giống nhau giữa các OS (string) hoặc tách riêng Windows/Linux và macOS. */
export type PlatformKeySpec = string | { readonly win: string; readonly mac: string }

/**
 * Base keymap: bộ phím nền phủ lên phím mặc định của NexGraph (shared/lib/commands.ts); phím người dùng tự sửa vẫn thắng.
 * Phím viết dạng chuẩn "mod+ctrl+alt+shift+phím" như eventToStroke; hợp âm hai bước cách nhau dấu cách.
 * Phím trùng với lệnh mặc định giao scope: lệnh đó phải được dời đi trong cùng bảng (hoặc chủ ý gán "" để bỏ phím),
 * nếu không nó bị tước phím bởi layerKeymap.
 */
export type BaseKeymapId = 'default' | 'vscode' | 'jetbrains' | 'sublime'

export const BASE_KEYMAPS: Record<BaseKeymapId, { label: string; keys: Record<string, PlatformKeySpec> }> = {
  default: { get label() { return tr('NexGraph (mặc định)') }, keys: {} },
  // Phím mặc định của NexGraph đã khớp chuẩn VS Code (kể cả editor.implementation = mod+f12) nên chỉ liệt kê điểm khác.
  vscode: {
    label: 'VS Code',
    keys: {
      'agent.toggle': 'mod+ctrl+i' // Open Chat; ⌘L / Ctrl+L trả về cho Expand Line Selection của editor
    }
  },
  jetbrains: {
    label: 'JetBrains',
    keys: {
      'command_palette.toggle': 'mod+shift+a', // Find Action
      'file_finder.toggle': 'mod+shift+o', // Go to File
      'editor.document_symbols': 'mod+f12', // File Structure
      'editor.workspace_symbols': 'mod+alt+o', // Go to Symbol
      'editor.goto_line': 'mod+l', // Go to Line/Column
      'agent.toggle': 'mod+shift+l', // dời đi để ⌘L / Ctrl+L thành Go to Line
      'agent.ask_selection': 'mod+k shift+q', // an toàn AppKit macOS (tránh bước 2 ⌘Q thoát app)
      'editor.definition': 'mod+b', // Go to Declaration or Usages
      'editor.peek_definition': '', // chủ ý bỏ trống để nhường alt+f12 cho terminal.toggle
      'dock.left': 'mod+k mod+b', // dời khỏi mod+b để nhường cho editor.definition
      // Windows giữ đủ 9/9 phím chuyển tab Ctrl+1..9 nên tool windows dùng Alt+1/5/6/9 chuẩn IntelliJ; macOS dùng ⌘1/5/6/9.
      'explorer.toggle': { win: 'alt+1', mac: 'mod+1' }, // Project
      'debug.toggle': { win: 'alt+5', mac: 'mod+5' }, // Debug
      'editor.diagnostics': { win: 'alt+6', mac: 'mod+6' }, // Problems
      'git_panel.toggle': { win: 'alt+9', mac: 'mod+9' }, // Git
      'terminal.toggle': 'alt+f12', // Terminal
      'debug.start': 'mod+alt+r', // Resume Program (không dùng ⌃D vì terminal cần Ctrl+D)
      'debug.step_over': 'f8',
      'debug.step_into': 'f7',
      'debug.step_out': 'shift+f8',
      'debug.stop': 'mod+f2',
      'debug.toggle_breakpoint': 'mod+f8',
      'task.rerun': 'mod+r', // Rerun
      'editor.rename': 'shift+f6', // Rename
      'editor.format': 'mod+alt+l', // Reformat Code
      'editor.code_actions': 'alt+enter', // Show Context Actions
      'editor.implementation': 'mod+alt+b', // Go to Implementation
      'editor.references': 'alt+f7', // Find Usages
      'editor.next_diagnostic': 'f2', // Next Highlighted Error
      'editor.previous_diagnostic': 'shift+f2'
    }
  },
  sublime: {
    label: 'Sublime Text',
    keys: {
      'editor.document_symbols': 'mod+r', // Goto Symbol
      'editor.workspace_symbols': 'mod+shift+r', // Goto Symbol in Project
      'editor.references': 'shift+f12', // Goto Reference; Default mới đã đặt implementation ở mod+f12 nên không bị tước
      'task.spawn': 'mod+shift+b', // Build With…
      'task.rerun': 'mod+b', // Build
      'dock.left': 'mod+k mod+b', // Toggle Side Bar; nhường ⌘B / Ctrl+B cho Build
      // ⌘1…⌘9 (macOS) / Ctrl+1…Ctrl+9 (Windows) chọn thẻ thứ n
      ...Object.fromEntries(Array.from({ length: 9 }, (_, n) => [`tab.activate_${n + 1}`, `mod+${n + 1}`]))
    }
  }
}
