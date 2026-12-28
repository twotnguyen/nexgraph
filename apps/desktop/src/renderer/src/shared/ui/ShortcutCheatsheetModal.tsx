import { useId, useLayoutEffect, useMemo, useRef, useState, useEffect, type KeyboardEvent as ReactKeyboardEvent } from 'react'
import { BASE_KEYMAPS } from '../lib/baseKeymaps'
import { localizeCommand } from '../lib/commandLabels'
import {
  COMMANDS,
  bindingFor,
  evalWhen,
  formatKey,
  isMacPlatform,
  resolveKeyContext,
  resolvePlatformKey,
  useActiveContext,
  useBaseKeymap,
  useKeybindings,
  type CommandDef,
  type KeyContext
} from '../lib/commands'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../lib/escapeStack'
import { fuzzyFilter } from '../lib/fuzzy'
import { useLocale } from '../lib/locale'
import { useActiveLocalShortcuts, type LocalShortcutMeta } from '../lib/viewShortcuts'
import './ShortcutCheatsheetModal.css'

export interface ShortcutCheatsheetModalProps {
  open: boolean
  onClose: () => void
  onEditShortcut?: (commandId: string) => void
}

const LOCAL_EN_TITLES: Record<string, string> = {
  'Bật/tắt toàn khung': 'Toggle Fullscreen View',
  'Phóng to': 'Zoom In',
  'Thu nhỏ': 'Zoom Out',
  'Đặt lại 100%': 'Reset Zoom to 100%',
  'Vừa khung xem': 'Fit to View',
  'Tìm / lọc cục bộ': 'Local Search / Filter',
  'Mở mã nguồn mục đang chọn': 'Open Source of Selected Item',
  'Đặt lại góc nhìn / Camera': 'Reset View / Camera',
  'Quay lại vùng trước': 'Camera Back',
  'Chuyển sub-tab trước': 'Previous Sub-tab',
  'Chuyển sub-tab sau': 'Next Sub-tab',
  'Nhảy tới sub-tab 1…9': 'Jump to Sub-tab 1…9',
  'Bật/tắt Inspector / Quan hệ': 'Toggle Inspector / Relations',
  'Bật/tắt Chẩn đoán / Phủ thay đổi': 'Toggle Diagnostics / Diff Overlay',
  'Lọc vấn đề chính / Xoay trục': 'Filter Primary Issues / Pivot',
  'Trang / cảnh trước': 'Previous Page / Scene',
  'Trang / cảnh sau': 'Next Page / Scene',
  'Mở nhanh bảng phím tắt (?)': 'Quick Open Shortcuts Cheatsheet (?)',
  'Góc nhìn hiện tại': 'Current View',
  'Đóng cài đặt': 'Close Settings',
  'Tìm cài đặt': 'Search Settings',
  'Đóng màn hình': 'Close Screen',
  'Tìm trong giấy phép': 'Search Licenses'
}

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'

const CANVAS_VIEWS = new Set(['graph', 'map', 'arch', 'c4', 'database', 'screens', 'flows', 'pages'])

function localizeLocalText(text: string, isEn: boolean): string {
  return isEn ? (LOCAL_EN_TITLES[text] ?? text) : text
}

function matchesContextualScope(cmd: CommandDef, ctx: KeyContext): boolean {
  if (cmd.deprecated) return false
  const scope = cmd.scope ?? 'global'
  if (scope === 'global') {
    if (ctx.activeView === 'graph' && cmd.id.startsWith('graph.')) return true
    if (ctx.activeView === 'diff' && cmd.id.startsWith('git.')) return true
    return false
  }
  if (cmd.when && !evalWhen(cmd.when, ctx)) return false
  switch (scope) {
    case 'terminal': return ctx.terminalFocus
    case 'tree': return ctx.treeFocus
    case 'search': return ctx.searchFocus
    case 'agent': return ctx.agentFocus
    case 'diff': return ctx.diffFocus || ctx.activeView === 'diff'
    case 'editor': return ctx.editorFocus || ctx.activeFileKind === 'code'
    case 'canvas': return ctx.canvasFocus
    case 'image': return ctx.imageFocus
    case 'markdown': return ctx.markdownTab
    case 'csv': return ctx.csvTab
    case 'svg': return ctx.svgTab
    case 'view': return ctx.viewShellFocus
    case 'debug': return ctx.debugStatus !== 'idle'
    case 'dialog': return false
  }
}

function describeActiveContext(ctx: KeyContext, isEn: boolean): string | null {
  if (ctx.terminalFocus) return 'Terminal'
  if (ctx.treeFocus) return isEn ? 'File Explorer' : 'Cây tệp'
  if (ctx.agentFocus) return isEn ? 'AI Assistant' : 'Trợ lý AI Nex'
  if (ctx.searchFocus) return isEn ? 'Project Search' : 'Tìm trong tệp'
  if (ctx.diffFocus || ctx.activeView === 'diff') return 'Git Diff'
  if (ctx.editorFocus) return 'Editor'
  if (ctx.markdownTab) return 'Markdown'
  if (ctx.csvTab) return 'CSV / TSV'
  if (ctx.svgTab) return 'SVG'
  if (ctx.imageFocus) return isEn ? 'Image Viewer' : 'Xem ảnh'
  if (ctx.activeView) return ctx.activeView
  if (ctx.activeFileKind === 'code') return 'Editor'
  return null
}

/**
 * Bảng tra cứu nhanh phím tắt 2 cột (`help.shortcuts` — `Ctrl+K /` / `⌘K /` hoặc `?` trên View):
 * - Cột 1: Phím khả dụng ngay tại đây (`useActiveLocalShortcuts()` + lệnh Registry khớp `activeFocus`/`activeView`).
 * - Cột 2: Phím tắt toàn cục theo nhóm đọc động từ `COMMANDS` & `bindingFor(id)` (phản ánh Base Keymap + Override + OS).
 * - Bấm vào lệnh Registry gọi `onEditShortcut(commandId)` nhảy thẳng sang `Cài đặt → Phím tắt`.
 */
export function ShortcutCheatsheetModal({ open, onClose, onEditShortcut }: ShortcutCheatsheetModalProps) {
  const locale = useLocale()
  const isEn = locale === 'en'
  const t = (viText: string, enText: string) => (isEn ? enText : viText)

  // Theo dõi mọi thay đổi keymap, base keymap, ngữ cảnh runtime và phím cục bộ.
  const keyOverrides = useKeybindings()
  const baseKeymapId = useBaseKeymap()
  const activeContext = useActiveContext()
  const localShortcuts = useActiveLocalShortcuts()
  const mac = isMacPlatform()

  const overlayId = useId()
  const titleId = useId()
  const [query, setQuery] = useState('')
  const [capturedCtx, setCapturedCtx] = useState<KeyContext | null>(null)
  const dialogRef = useRef<HTMLDivElement>(null)
  const searchRef = useRef<HTMLInputElement>(null)
  const previousFocusRef = useRef<HTMLElement | null>(null)
  const onCloseRef = useRef(onClose)
  onCloseRef.current = onClose

  useEscapeLayer(ESCAPE_PRIORITY.DIALOG, open, onClose)

  // Chụp ngữ cảnh DOM trước khi di chuyển focus vào ô tìm kiếm của hộp thoại.
  useLayoutEffect(() => {
    if (!open) return
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null
    previousFocusRef.current = prev
    setCapturedCtx(resolveKeyContext(prev))
    setQuery('')
    searchRef.current?.focus()
    return () => {
      const target = previousFocusRef.current
      previousFocusRef.current = null
      if (target?.isConnected) target.focus()
    }
  }, [open])

  useEffect(() => {
    if (!open) return
    window.dispatchEvent(new CustomEvent('nexgraph:overlay-open', { detail: overlayId }))
    const onOverlayOpen = (event: Event) => {
      if ((event as CustomEvent<string>).detail !== overlayId) onCloseRef.current()
    }
    window.addEventListener('nexgraph:overlay-open', onOverlayOpen)
    return () => window.removeEventListener('nexgraph:overlay-open', onOverlayOpen)
  }, [open, overlayId])

  const effectiveCtx = useMemo<KeyContext>(() => {
    const base = capturedCtx ?? resolveKeyContext(null)
    const otherRegionFocus = base.editorFocus || base.terminalFocus || base.treeFocus || base.searchFocus || base.agentFocus || base.diffFocus
    const imageFocus = base.imageFocus || (!otherRegionFocus && activeContext.activeFileKind === 'image')
    const canvasFocus = base.canvasFocus || (!otherRegionFocus && !imageFocus && CANVAS_VIEWS.has(activeContext.activeView ?? ''))
    const viewShellFocus = base.viewShellFocus || (!base.editorFocus && !base.terminalFocus && !!activeContext.activeView)
    return {
      ...base,
      ...activeContext,
      imageFocus,
      canvasFocus,
      viewShellFocus,
      markdownTab: activeContext.activeFileKind === 'markdown',
      csvTab: activeContext.activeFileKind === 'csv',
      svgTab: activeContext.activeFileKind === 'svg',
      debugStopped: activeContext.debugStatus === 'stopped',
      debugNotStopped: activeContext.debugStatus !== 'stopped',
      fileTabActive: activeContext.activeFileKind !== null
    }
  }, [capturedCtx, activeContext])

  const trimmedQuery = query.trim()

  const filteredLocalShortcuts = useMemo<LocalShortcutMeta[]>(() => {
    const items = [...localShortcuts]
    if (!trimmedQuery) return items
    return fuzzyFilter(items, trimmedQuery, (item) => {
      const resolved = resolvePlatformKey(item.key, mac)
      const formatted = resolved ? formatKey(resolved, mac) : ''
      const title = localizeLocalText(item.title, isEn)
      const cat = item.category ? localizeLocalText(item.category, isEn) : ''
      return `${title} ${item.title} ${cat} ${item.scope ?? ''} ${resolved} ${formatted}`
    }).map((entry) => entry.item)
  }, [localShortcuts, trimmedQuery, mac, isEn])

  const contextualCommands = useMemo<CommandDef[]>(() => {
    void keyOverrides
    void baseKeymapId
    const matching = COMMANDS.filter((cmd) => matchesContextualScope(cmd, effectiveCtx) && (trimmedQuery || bindingFor(cmd.id)))
    if (!trimmedQuery) return matching
    return fuzzyFilter(matching, trimmedQuery, (cmd) => {
      const { title, category } = localizeCommand(cmd)
      const raw = bindingFor(cmd.id)
      return `${category} ${title} ${cmd.title} ${cmd.id} ${cmd.keywords ?? ''} ${raw} ${raw ? formatKey(raw, mac) : ''}`
    }).map((entry) => entry.item)
  }, [effectiveCtx, trimmedQuery, keyOverrides, baseKeymapId, mac])

  const groupedGlobalCommands = useMemo(() => {
    void keyOverrides
    void baseKeymapId
    const pool = trimmedQuery
      ? COMMANDS.filter((cmd) => !cmd.deprecated)
      : COMMANDS.filter((cmd) => !cmd.deprecated && (cmd.scope ?? 'global') === 'global' && Boolean(bindingFor(cmd.id)))

    const matched = trimmedQuery
      ? fuzzyFilter(pool, trimmedQuery, (cmd) => {
          const { title, category } = localizeCommand(cmd)
          const raw = bindingFor(cmd.id)
          return `${category} ${title} ${cmd.title} ${cmd.id} ${cmd.keywords ?? ''} ${raw} ${raw ? formatKey(raw, mac) : ''}`
        }).map((entry) => entry.item)
      : pool

    const groups = new Map<string, CommandDef[]>()
    for (const cmd of matched) {
      const { category } = localizeCommand(cmd)
      const list = groups.get(category)
      if (list) list.push(cmd)
      else groups.set(category, [cmd])
    }
    return Array.from(groups.entries())
  }, [trimmedQuery, keyOverrides, baseKeymapId, mac])

  if (!open) return null

  const contextBadge = describeActiveContext(effectiveCtx, isEn)
  const baseLabel = BASE_KEYMAPS[baseKeymapId]?.label ?? baseKeymapId
  const osLabel = mac ? 'macOS' : 'Windows / Linux'

  const handleKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    if (event.key !== 'Tab' || !dialogRef.current) return
    const focusables = Array.from(dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
    if (focusables.length === 0) return
    const first = focusables[0]
    const last = focusables[focusables.length - 1]
    if (event.shiftKey && document.activeElement === first) {
      event.preventDefault()
      last.focus()
    } else if (!event.shiftKey && document.activeElement === last) {
      event.preventDefault()
      first.focus()
    }
  }

  const renderCommandRow = (cmd: CommandDef) => {
    const { title } = localizeCommand(cmd)
    const raw = bindingFor(cmd.id)
    const formatted = raw ? formatKey(raw, mac) : ''
    return (
      <li key={cmd.id}>
        <button
          type="button"
          className="cheatsheet-row"
          data-command-id={cmd.id}
          title={onEditShortcut ? t('Bấm để đổi phím tắt này trong Cài đặt', 'Click to customize this shortcut in Settings') : undefined}
          onClick={() => onEditShortcut?.(cmd.id)}
        >
          <span className="cheatsheet-row-label">{title}</span>
          <kbd className={`cheatsheet-kbd${formatted ? '' : ' cheatsheet-kbd--empty'}`}>{formatted || '—'}</kbd>
        </button>
      </li>
    )
  }

  return (
    <div
      className="cheatsheet-backdrop"
      onPointerDown={(event) => {
        if (event.target === event.currentTarget) onClose()
      }}
    >
      <div
        ref={dialogRef}
        className="cheatsheet-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        onKeyDown={handleKeyDown}
      >
        <header className="cheatsheet-header">
          <div className="cheatsheet-title-wrap">
            <h2 id={titleId}>{t('Bảng tra cứu nhanh phím tắt', 'Keyboard Shortcuts Cheatsheet')}</h2>
            <span className="cheatsheet-meta">
              {osLabel} · {baseLabel}
            </span>
          </div>
          <button
            type="button"
            className="cheatsheet-close"
            aria-label={t('Đóng bảng phím tắt', 'Close shortcuts cheatsheet')}
            onClick={onClose}
          >
            ×
          </button>
        </header>

        <div className="cheatsheet-search-bar">
          <input
            ref={searchRef}
            type="search"
            className="cheatsheet-search-input"
            aria-label={t('Lọc nhanh phím tắt', 'Filter shortcuts')}
            placeholder={t('Tìm lệnh, chức năng hoặc tổ hợp phím…', 'Search commands, actions, or keybindings…')}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
          />
        </div>

        <div className="cheatsheet-columns">
          <section
            className="cheatsheet-col"
            aria-label={t('Khả dụng ngay tại đây', 'Available right here')}
          >
            <h3 className="cheatsheet-col-heading">
              <span>{t('Khả dụng ngay tại đây', 'Available right here')}</span>
              {contextBadge && <span className="cheatsheet-col-badge">{contextBadge}</span>}
            </h3>

            {filteredLocalShortcuts.length === 0 && contextualCommands.length === 0 ? (
              <p className="cheatsheet-empty">
                {trimmedQuery
                  ? t('Không có phím cục bộ nào khớp từ khoá.', 'No contextual shortcuts match your search.')
                  : t('Chưa có phím tắt cục bộ riêng tại vùng đang chọn.', 'No context-specific shortcuts for the current focus.')}
              </p>
            ) : (
              <>
                {filteredLocalShortcuts.length > 0 && (
                  <div className="cheatsheet-group">
                    <h4 className="cheatsheet-group-title">{t('Thao tác cục bộ', 'Local actions')}</h4>
                    <ul className="cheatsheet-list">
                      {filteredLocalShortcuts.map((item, idx) => {
                        const resolved = resolvePlatformKey(item.key, mac)
                        const formatted = resolved ? formatKey(resolved, mac) : ''
                        const title = localizeLocalText(item.title, isEn)
                        return (
                          <li key={`${item.scope ?? 'local'}-${resolved}-${idx}`} className="cheatsheet-row">
                            <span className="cheatsheet-row-label">
                              {title}
                              {item.scope && <span className="cheatsheet-row-tag">{item.scope}</span>}
                            </span>
                            <kbd className="cheatsheet-kbd">{formatted || '—'}</kbd>
                          </li>
                        )
                      })}
                    </ul>
                  </div>
                )}

                {contextualCommands.length > 0 && (
                  <div className="cheatsheet-group">
                    <h4 className="cheatsheet-group-title">{t('Lệnh theo ngữ cảnh', 'Contextual commands')}</h4>
                    <ul className="cheatsheet-list">
                      {contextualCommands.map(renderCommandRow)}
                    </ul>
                  </div>
                )}
              </>
            )}
          </section>

          <section
            className="cheatsheet-col"
            aria-label={t('Phím tắt toàn cục theo nhóm', 'Global shortcuts by category')}
          >
            <h3 className="cheatsheet-col-heading">
              <span>{t('Phím tắt toàn cục theo nhóm', 'Global shortcuts by category')}</span>
            </h3>

            {groupedGlobalCommands.length === 0 ? (
              <p className="cheatsheet-empty">
                {t('Không tìm thấy lệnh nào khớp.', 'No matching commands found.')}
              </p>
            ) : (
              groupedGlobalCommands.map(([category, commands]) => (
                <div key={category} className="cheatsheet-group">
                  <h4 className="cheatsheet-group-title">{category}</h4>
                  <ul className="cheatsheet-list">
                    {commands.map(renderCommandRow)}
                  </ul>
                </div>
              ))
            )}
          </section>
        </div>

        <footer className="cheatsheet-footer">
          <span>
            {onEditShortcut
              ? t('Bấm vào một lệnh để tuỳ chỉnh phím tắt trong Cài đặt.', 'Click any command to customize its shortcut in Settings.')
              : t('Mở Cài đặt → Phím tắt để tuỳ chỉnh.', 'Open Settings → Keybindings to customize.')}
          </span>
          <span>
            {t('Nhấn {esc} để đóng', 'Press {esc} to close').replace('{esc}', formatKey('escape', mac))}
          </span>
        </footer>
      </div>
    </div>
  )
}
