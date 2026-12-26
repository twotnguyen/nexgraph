import { useSyncExternalStore } from 'react'
import { tr } from '../../i18n/strings'
import { useLocale } from './locale'

export type Theme = 'light' | 'dark'
const storageKey = 'nexgraph.theme'

export type ThemeOption = {
  id: string
  name: string
  appearance: Theme
  swatches?: readonly [string, string, string]
}

/** Bảng màu từng theme nằm trong styles.css (`:root[data-theme='…']`); các theme ngoài light/dark lấy từ theme MIT của Wu. Extension thêm theme bằng `addThemes`. */
export const THEMES: ThemeOption[] = [
  { id: 'light', get name() { return tr('NexGraph Sáng') }, appearance: 'light', swatches: ['#f4f6f9', '#ffffff', '#205eac'] },
  { id: 'wu-light', name: 'Studio Light', appearance: 'light', swatches: ['#f6f7f9', '#ffffff', '#3b6fe0'] },
  { id: 'one-light', name: 'One Light', appearance: 'light', swatches: ['#fafafa', '#f0f0f1', '#4078f2'] },
  { id: 'catppuccin-latte', name: 'Catppuccin Latte', appearance: 'light', swatches: ['#eff1f5', '#e6e9ef', '#1e66f5'] },
  { id: 'dark', get name() { return tr('NexGraph Tối') }, appearance: 'dark', swatches: ['#101720', '#182231', '#83baff'] },
  { id: 'wu-dark', name: 'Studio Dark', appearance: 'dark', swatches: ['#14161b', '#1c1f26', '#6da3ff'] },
  { id: 'one-dark', name: 'One Dark', appearance: 'dark', swatches: ['#282c34', '#21252b', '#61afef'] },
  { id: 'catppuccin-frappe', name: 'Catppuccin Frappé', appearance: 'dark', swatches: ['#303446', '#292c3c', '#8caaee'] },
  { id: 'catppuccin-macchiato', name: 'Catppuccin Macchiato', appearance: 'dark', swatches: ['#24273a', '#1e2030', '#8aadf4'] },
  { id: 'catppuccin-mocha', name: 'Catppuccin Mocha', appearance: 'dark', swatches: ['#1e1e2e', '#181825', '#89b4fa'] }
]

export function currentTheme(): Theme {
  const classes = document.body?.classList
  if (window.nexgraph?.host) {
    return classes?.contains('vscode-dark') || classes?.contains('vscode-high-contrast') ? 'dark' : 'light'
  }
  return document.documentElement.dataset.appearance === 'dark' ? 'dark' : 'light'
}

export function currentThemeId(): string {
  return document.documentElement.dataset.theme ?? currentTheme()
}

let themeSyncSeq = 0
let themeSwitchRaf = 0

/**
 * Ép Chromium/Electron làm mới MatchedPropertiesCache + GPU raster layers ngay khi đổi chủ đề
 * để tránh lỗi giữ màu nền/chữ của chủ đề cũ trên các vùng dùng display:contents, container hoặc mask-image.
 */
function flushThemeStyles(appearance: Theme, themeId: string): void {
  const root = document.documentElement
  root.classList.add('nx-theme-switching')
  root.style.colorScheme = appearance
  if (document.head) {
    let syncStyle = document.getElementById('nx-theme-sync')
    if (!syncStyle) {
      syncStyle = document.createElement('style')
      syncStyle.id = 'nx-theme-sync'
      document.head.appendChild(syncStyle)
    }
    themeSyncSeq += 1
    const safeId = themeId.replace(/[^a-zA-Z0-9_-]/g, '')
    syncStyle.textContent =
      `:root[data-theme='${safeId}']{--nx-theme-rev:${themeSyncSeq}}` +
      `body,.workspace-shell,.workbench-bar,.status-bar{--nx-theme-rev:${themeSyncSeq}}`
  }
  void root.offsetWidth
  if (typeof requestAnimationFrame === 'function') {
    if (themeSwitchRaf) cancelAnimationFrame(themeSwitchRaf)
    themeSwitchRaf = requestAnimationFrame(() => {
      themeSwitchRaf = 0
      root.classList.remove('nx-theme-switching')
    })
  } else {
    root.classList.remove('nx-theme-switching')
  }
}

/** Đổi theme trong phiên mà không lưu: dùng để xem trước khi rê qua danh sách. */
export function previewTheme(id: string): void {
  const theme = THEMES.find((t) => t.id === id) ?? THEMES[0]
  const root = document.documentElement
  const changed = root.dataset.appearance !== theme.appearance || root.dataset.theme !== theme.id
  root.dataset.appearance = theme.appearance
  root.dataset.theme = theme.id
  if (changed) flushThemeStyles(theme.appearance, theme.id)
}

export function initializeTheme(): void {
  if (window.nexgraph?.host) return
  let saved: string | null = null
  try {
    saved = localStorage.getItem(storageKey)
  } catch {
    // App vẫn dùng được khi môi trường không cho lưu cài đặt.
  }
  const matched = saved ? THEMES.find((t) => t.id === saved)?.id : undefined
  previewTheme(matched
    ?? (window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'))
}

export function setTheme(id: string): void {
  previewTheme(id)
  try {
    localStorage.setItem(storageKey, id)
  } catch {
    // Áp dụng được trong phiên hiện tại ngay cả khi không lưu được.
  }
}

export function observeTheme(onChange: () => void): () => void {
  const observer = new MutationObserver(onChange)
  if (window.nexgraph?.host) observer.observe(document.body, { attributes: true, attributeFilter: ['class'] })
  else observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  return () => observer.disconnect()
}

export function useTheme(): Theme {
  useLocale()
  return useSyncExternalStore(observeTheme, currentTheme)
}

export function useThemeId(): string {
  useLocale()
  return useSyncExternalStore(observeTheme, currentThemeId)
}

const THEMES_CHANGED = 'nexgraph:themes'
/** Theme của extension: thêm vào danh sách và áp bảng màu bằng một thẻ <style> (biến màu đã kiểm ở main). Theme đã lưu là theme extension thì áp lại. */
export function addThemes(themes: readonly { id: string; name: string; appearance: Theme; colors: Record<string, string> }[]): void {
  let style = document.getElementById('nexgraph-extension-themes')
  if (!style) {
    style = document.createElement('style')
    style.id = 'nexgraph-extension-themes'
    document.head.appendChild(style)
  }
  for (let i = THEMES.length - 1; i >= 0; i--) if (THEMES[i].id.startsWith('ext-')) THEMES.splice(i, 1)
  THEMES.push(...themes.map(({ id, name, appearance, colors }) => ({
    id,
    name,
    appearance,
    swatches: [
      colors['--color-bg'] ?? (appearance === 'dark' ? '#101720' : '#f4f6f9'),
      colors['--color-surface'] ?? (appearance === 'dark' ? '#182231' : '#ffffff'),
      colors['--blue'] ?? colors['--violet'] ?? (appearance === 'dark' ? '#83baff' : '#205eac')
    ] as readonly [string, string, string]
  })))
  style.textContent = themes.map((t) => `:root[data-theme='${t.id}']{${Object.entries(t.colors).map(([k, v]) => `${k}:${v}`).join(';')}}`).join('\n')
  let saved: string | null = null
  try { saved = localStorage.getItem(storageKey) } catch { /* bỏ qua */ }
  const activeId = currentThemeId()
  if (saved?.startsWith('ext-') && themes.some((t) => t.id === saved) && activeId !== saved) {
    previewTheme(saved)
  } else if (activeId.startsWith('ext-') && !THEMES.some((t) => t.id === activeId)) {
    // Theme extension đang dùng vừa bị gỡ: rơi về chủ đề mặc định để không bị mất biến CSS.
    const fallback: Theme = window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light'
    setTheme(fallback)
  }
  themesVersion++
  window.dispatchEvent(new Event(THEMES_CHANGED))
}
let themesVersion = 0
/** Số lần danh sách theme đổi: component đọc THEMES dùng để vẽ lại khi extension thêm theme. */
export const useThemesVersion = (): number => {
  const locale = useLocale()
  const version = useSyncExternalStore((l) => { window.addEventListener(THEMES_CHANGED, l); return () => window.removeEventListener(THEMES_CHANGED, l) }, () => themesVersion)
  return version * 2 + (locale === 'en' ? 1 : 0)
}
