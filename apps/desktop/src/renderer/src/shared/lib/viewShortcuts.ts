import { useEffect, useRef, useSyncExternalStore, type RefObject } from 'react'
import { eventToStroke, resolveKeyContext, runCommand, type PlatformKeySpec } from './commands'

/** Metadata cho phím cục bộ đang hoạt động để Shortcut Cheatsheet Modal tự động hiển thị cột "Khả dụng ngay tại đây". */
export interface LocalShortcutMeta {
  key: PlatformKeySpec
  title: string
  category?: string
  scope?: string
}

export type CustomKeyHandler = Record<string, () => void> | ((stroke: string, event: KeyboardEvent) => boolean | undefined)

/** Bộ handler theo Universal View Grammar cho toàn bộ 17 góc nhìn và Canvas. */
export interface ViewShortcutHandlers {
  /** Bật/tắt kích hoạt cho view hiện tại (mặc định true). */
  enabled?: boolean
  /** Tên view/ngữ cảnh hiển thị trong Cheatsheet Modal (vd 'GraphCanvas', 'DatabaseView'). */
  scopeLabel?: string
  onFullscreen?: () => void
  onZoomIn?: () => void
  onZoomOut?: () => void
  onZoomReset?: () => void
  onFit?: () => void
  onLocalSearch?: () => void
  onOpenCode?: () => void
  onResetView?: () => void
  onCameraBack?: () => void
  onSubtabPrev?: () => void
  onSubtabNext?: () => void
  onSubtabIndex?: (index: number) => void
  onToggleInspector?: () => void
  onToggleDiffDiag?: () => void
  onToggleAnomaly?: () => void
  onPagePrev?: () => void
  onPageNext?: () => void
  /** Phím đặc thù của từng view theo chuỗi stroke chuẩn (đọc theo event.code, an toàn Telex/VNI). */
  onCustomKey?: CustomKeyHandler
  /** Metadata phím cục bộ bổ sung cho Cheatsheet Modal (ví dụ mô tả các phím trong onCustomKey). */
  localShortcuts?: readonly LocalShortcutMeta[]
}

const LOCAL_SHORTCUTS_CHANGED = 'nexgraph:local-shortcuts'
const activeLocalRegistry = new Map<symbol, readonly LocalShortcutMeta[]>()
let cachedLocalSnapshot: LocalShortcutMeta[] = []

function rebuildLocalSnapshot(): void {
  const next: LocalShortcutMeta[] = []
  for (const list of activeLocalRegistry.values()) {
    for (const item of list) next.push(item)
  }
  cachedLocalSnapshot = next
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(LOCAL_SHORTCUTS_CHANGED))
}

/** Đăng ký danh mục phím cục bộ đang khả dụng ở màn/panel hiện tại; trả về hàm gỡ khi unmount. */
export function registerActiveLocalShortcuts(items: readonly LocalShortcutMeta[]): () => void {
  const token = Symbol('local-shortcuts')
  if (items.length > 0) {
    activeLocalRegistry.set(token, [...items])
    rebuildLocalSnapshot()
  }
  return () => {
    if (activeLocalRegistry.delete(token)) rebuildLocalSnapshot()
  }
}

/** Lấy danh mục phím cục bộ đang khả dụng ở ngữ cảnh hiện tại. */
export function getActiveLocalShortcuts(): LocalShortcutMeta[] {
  return [...cachedLocalSnapshot]
}

const subscribeLocal = (notify: () => void) => {
  window.addEventListener(LOCAL_SHORTCUTS_CHANGED, notify)
  return () => window.removeEventListener(LOCAL_SHORTCUTS_CHANGED, notify)
}

/** Hook React theo dõi danh mục phím cục bộ đang hoạt động cho Cheatsheet Modal. */
export const useActiveLocalShortcuts = (): readonly LocalShortcutMeta[] =>
  useSyncExternalStore(subscribeLocal, () => cachedLocalSnapshot)

function buildAutoMeta(handlers: ViewShortcutHandlers): LocalShortcutMeta[] {
  const scope = handlers.scopeLabel
  const category = scope ?? 'Góc nhìn hiện tại'
  const out: LocalShortcutMeta[] = []
  if (handlers.onFullscreen) out.push({ key: 'f', title: 'Bật/tắt toàn khung', category, scope })
  if (handlers.onZoomIn) out.push({ key: '=', title: 'Phóng to', category, scope })
  if (handlers.onZoomOut) out.push({ key: '-', title: 'Thu nhỏ', category, scope })
  if (handlers.onZoomReset) out.push({ key: '0', title: 'Đặt lại 100%', category, scope })
  if (handlers.onFit) out.push({ key: 'shift+0', title: 'Vừa khung xem', category, scope })
  if (handlers.onLocalSearch) out.push({ key: '/', title: 'Tìm / lọc cục bộ', category, scope })
  if (handlers.onOpenCode) out.push({ key: 'enter', title: 'Mở mã nguồn mục đang chọn', category, scope })
  if (handlers.onResetView) out.push({ key: 'r', title: 'Đặt lại góc nhìn / Camera', category, scope })
  if (handlers.onCameraBack) out.push({ key: 'backspace', title: 'Quay lại vùng trước', category, scope })
  if (handlers.onSubtabPrev) out.push({ key: '[', title: 'Chuyển sub-tab trước', category, scope })
  if (handlers.onSubtabNext) out.push({ key: ']', title: 'Chuyển sub-tab sau', category, scope })
  if (handlers.onSubtabIndex) out.push({ key: 'mod+alt+1', title: 'Nhảy tới sub-tab 1…9', category, scope })
  if (handlers.onToggleInspector) out.push({ key: 'i', title: 'Bật/tắt Inspector / Quan hệ', category, scope })
  if (handlers.onToggleDiffDiag) out.push({ key: 'd', title: 'Bật/tắt Chẩn đoán / Phủ thay đổi', category, scope })
  if (handlers.onToggleAnomaly) out.push({ key: 'x', title: 'Lọc vấn đề chính / Xoay trục', category, scope })
  if (handlers.onPagePrev) out.push({ key: 'shift+arrowleft', title: 'Trang / cảnh trước', category, scope })
  if (handlers.onPageNext) out.push({ key: 'shift+arrowright', title: 'Trang / cảnh sau', category, scope })
  out.push({ key: 'shift+/', title: 'Mở nhanh bảng phím tắt (?)', category, scope })
  if (handlers.localShortcuts) {
    for (const item of handlers.localShortcuts) {
      out.push({ ...item, category: item.category ?? category, scope: item.scope ?? scope })
    }
  }
  return out
}

const INTERACTIVE_ENTER_SELECTOR = 'button, a[href], summary, [role="button"], [role="link"], [role="tab"], [role="menuitem"], [role="option"], [role="switch"], [role="checkbox"]'

/**
 * Triển khai Universal View Grammar cho 17 góc nhìn & Canvas:
 * - Đọc theo event.code (qua eventToStroke) nên an toàn 100% với bộ gõ tiếng Việt Telex/VNI và macOS Option.
 * - Phím đơn chỉ kích hoạt khi `!inputFocus && !editorFocus && !terminalFocus && !dialogOpen`.
 * - Riêng `Mod+F`, `Mod+Alt+1..9` và `Mod+=/-/0/Shift+0` được phép chạy khi focus trong view kể cả đang ở ô lọc.
 * - Phím `?` mở nhanh `help.shortcuts`.
 */
export function useViewShortcuts(containerRef: RefObject<HTMLElement | null>, handlers: ViewShortcutHandlers): void {
  const latest = useRef(handlers)
  latest.current = handlers
  const enabled = handlers.enabled ?? true

  // Tự động đăng ký metadata phím cục bộ khả dụng cho Cheatsheet Modal (chỉ cập nhật khi nội dung metadata thay đổi).
  const metaJson = enabled ? JSON.stringify(buildAutoMeta(handlers)) : ''

  useEffect(() => {
    if (!enabled || !metaJson) return
    return registerActiveLocalShortcuts(JSON.parse(metaJson) as LocalShortcutMeta[])
  }, [enabled, metaJson])

  useEffect(() => {
    if (!enabled) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return
      const targetEl = event.target instanceof Element ? event.target : null
      if (targetEl?.closest('[data-keymap-recorder]')) return

      const ctx = resolveKeyContext(event.target)
      if (ctx.dialogOpen || ctx.editorFocus || ctx.terminalFocus) return

      const container = containerRef.current
      const insideContainer = !!(container && targetEl && container.contains(targetEl))
      const onBodyOrRoot = !targetEl || targetEl === document.body || targetEl === document.documentElement
      if (container && !insideContainer && !onBodyOrRoot) return
      if (!insideContainer && (ctx.treeFocus || ctx.searchFocus || ctx.agentFocus)) return

      const stroke = eventToStroke(event)
      if (!stroke) return
      const h = latest.current

      // 1. Nhóm phím có modifier cho phép chạy cả khi đang ở ô lọc bên trong view.
      const allowInFilterInput = !ctx.inputFocus || insideContainer
      if (allowInFilterInput) {
        if (stroke === 'mod+f' && h.onLocalSearch) {
          event.preventDefault()
          event.stopPropagation()
          h.onLocalSearch()
          return
        }
        if ((stroke === 'mod+=' || stroke === 'mod+shift+=') && h.onZoomIn) {
          event.preventDefault()
          event.stopPropagation()
          h.onZoomIn()
          return
        }
        if (stroke === 'mod+-' && h.onZoomOut) {
          event.preventDefault()
          event.stopPropagation()
          h.onZoomOut()
          return
        }
        if (stroke === 'mod+0' && h.onZoomReset) {
          event.preventDefault()
          event.stopPropagation()
          h.onZoomReset()
          return
        }
        if (stroke === 'mod+shift+0' && h.onFit) {
          event.preventDefault()
          event.stopPropagation()
          h.onFit()
          return
        }
        const subtabMatch = /^mod\+alt\+([1-9])$/.exec(stroke)
        if (subtabMatch && h.onSubtabIndex) {
          event.preventDefault()
          event.stopPropagation()
          h.onSubtabIndex(Number(subtabMatch[1]))
          return
        }
      }

      // 2. Single-Key & View Grammar Guard: chặn khi đang gõ trong ô nhập liệu.
      if (ctx.inputFocus) return

      // Phím ? mở nhanh bảng phím tắt theo ngữ cảnh.
      if (stroke === 'shift+/' || (event.key === '?' && !event.metaKey && !event.ctrlKey && !event.altKey)) {
        if (runCommand('help.shortcuts')) {
          event.preventDefault()
          event.stopPropagation()
        }
        return
      }

      const fire = (fn?: () => void): boolean => {
        if (!fn) return false
        event.preventDefault()
        event.stopPropagation()
        fn()
        return true
      }

      if (stroke === 'f' && fire(h.onFullscreen)) return
      if ((stroke === '=' || stroke === 'shift+=') && fire(h.onZoomIn)) return
      if (stroke === '-' && fire(h.onZoomOut)) return
      if (stroke === '0' && fire(h.onZoomReset)) return
      if (stroke === 'shift+0' && fire(h.onFit)) return
      if (stroke === '/' && fire(h.onLocalSearch)) return
      if (stroke === 'enter' && !targetEl?.closest(INTERACTIVE_ENTER_SELECTOR) && fire(h.onOpenCode)) return
      if (stroke === 'r' && fire(h.onResetView)) return
      if (stroke === 'backspace' && fire(h.onCameraBack)) return
      if (stroke === '[' && fire(h.onSubtabPrev)) return
      if (stroke === ']' && fire(h.onSubtabNext)) return
      if (stroke === 'i' && fire(h.onToggleInspector)) return
      if (stroke === 'd' && fire(h.onToggleDiffDiag)) return
      if (stroke === 'x' && fire(h.onToggleAnomaly)) return
      if ((stroke === 'shift+arrowleft' || stroke === 'pageup') && fire(h.onPagePrev)) return
      if ((stroke === 'shift+arrowright' || stroke === 'pagedown') && fire(h.onPageNext)) return

      // 3. Phím đặc thù của từng view (onCustomKey).
      if (h.onCustomKey) {
        if (typeof h.onCustomKey === 'function') {
          if (h.onCustomKey(stroke, event) === true) {
            event.preventDefault()
            event.stopPropagation()
          }
        } else {
          const customFn = h.onCustomKey[stroke]
          if (customFn) {
            if (stroke === 'space' && targetEl?.closest(INTERACTIVE_ENTER_SELECTOR)) return
            event.preventDefault()
            event.stopPropagation()
            customFn()
          }
        }
      }
    }
    window.addEventListener('keydown', onKeyDown, false)
    return () => window.removeEventListener('keydown', onKeyDown, false)
  }, [containerRef, enabled])
}
