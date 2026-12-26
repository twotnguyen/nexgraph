import { useMemo, useRef, useState } from 'react'
import { Icon } from '../../shared/ui/icons'
import { THEMES, currentThemeId, previewTheme, setTheme, useThemesVersion } from '../../shared/lib/useTheme'
import { runCommand, useCommand } from '../../shared/lib/commands'
import { Highlight, Picker } from '../../shared/ui/Picker'
import { tr } from '../../i18n/strings'

export const openThemePicker = (): void => void runCommand('theme_selector.toggle')

// Như Wu: theme tối trước, rồi theo tên. Tính lúc mở vì extension có thể thêm theme sau khi app chạy.
const ordered = () => [...THEMES].sort((a, b) => (a.appearance === b.appearance ? 0 : a.appearance === 'dark' ? -1 : 1) || a.name.localeCompare(b.name, 'vi'))
type Theme = (typeof THEMES)[number]
const themeKey = (theme: Theme) => theme.id
const themeName = (theme: Theme) => theme.name

/** Gắn một lần ở thanh tiêu đề: mở bằng lệnh theme_selector.toggle (mặc định ⌘K rồi ⌘T). */
export function ThemePickerHost() {
  const [open, setOpen] = useState(false)
  useCommand('theme_selector.toggle', () => setOpen((v) => !v))
  return open ? <ThemePicker onClose={() => setOpen(false)} /> : null
}

/** Bảng chọn theme kiểu Wu: rê hoặc dùng phím mũi tên để xem trước, Enter lưu, Esc trả lại theme cũ. */
export function ThemePicker({ onClose }: { onClose: () => void }) {
  const original = useRef(currentThemeId())
  const version = useThemesVersion()
  const items = useMemo(() => { void version; return ordered() }, [version])
  return (
    <Picker label={tr('Chọn chủ đề màu')} placeholder={tr('Chọn chủ đề màu…')} className="theme-picker" items={items} itemKey={themeKey} itemText={themeName}
      initialKey={original.current} empty={tr('Không có chủ đề màu khớp')} itemData={(theme) => ({ 'data-theme-id': theme.id })}
      onActive={(theme) => previewTheme(theme.id)}
      onCancel={() => { previewTheme(original.current); onClose() }}
      onPick={(theme) => { setTheme(theme.id); onClose() }}
      renderItem={(theme, positions) => {
        const appearanceLabel = theme.appearance === 'dark' ? tr('Tối') : tr('Sáng')
        const redundantTone = theme.name.toLocaleLowerCase('vi').includes(appearanceLabel.toLocaleLowerCase('vi'))
        return <>
          <span style={{ display: 'inline-flex', alignItems: 'center', gap: 8, minWidth: 0 }}>
            {theme.swatches && (
              <span aria-hidden="true" style={{ display: 'inline-flex', alignItems: 'center', gap: 3, flexShrink: 0 }}>
                {theme.swatches.map((hex, i) => (
                  <span
                    key={`${theme.id}-sw-${i}`}
                    style={{
                      width: 10,
                      height: 10,
                      borderRadius: '50%',
                      background: hex,
                      border: '1px solid var(--color-border)',
                      display: 'inline-block'
                    }}
                  />
                ))}
              </span>
            )}
            <Highlight text={theme.name} positions={positions} />
          </span>
          {!redundantTone && <small>{appearanceLabel}</small>}
          {theme.id === original.current && <Icon name="check" size={14} />}
        </>
      }} />
  )
}
