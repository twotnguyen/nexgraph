import { useEffect, useState, type KeyboardEvent } from 'react'
import { tr } from '../../i18n/strings'
import { Icon } from '../../shared/ui/icons'
import { DB_MODE_GROUPS, quickModes, readRecentModes, storeRecentModes, type DbModeBarItem } from './dbModes'
import { useMenu } from './lib/useMenu'

export const modeTabId = (idBase: string, modeId: string): string => `${idBase}-tab-${modeId}`
export const modePanelId = (idBase: string): string => `${idBase}-panel`

interface DbModeBarProps<T extends string> {
  /** Tiền tố id để tab trỏ tới vùng nội dung bằng `aria-controls`. */
  idBase: string
  modes: readonly DbModeBarItem<T>[]
  active: T
  onSelect: (id: T) => void
}

/**
 * Bộ chọn góc nhìn của thẻ Cơ sở dữ liệu, vừa trong một hàng công cụ: nút "Góc nhìn" mở menu đủ mọi chế độ chia nhóm
 * (Cấu trúc / Hành vi & mã nguồn / Tài liệu), kèm ba tab nhanh cho các chế độ dùng gần nhất. Tab điều hướng bằng phím
 * mũi tên, Home, End như `WorkspaceTabBar`. Chỉ vẽ khi có từ hai chế độ trở lên.
 */
export function DbModeBar<T extends string>({ idBase, modes, active, onSelect }: DbModeBarProps<T>) {
  const menu = useMenu()
  // Thứ tự dùng gần nhất, mới nhất trước. Chế độ đang xem luôn có trong danh sách, kể cả khi vỏ đổi chế độ hộ (nhảy sang ERD).
  const [recent, setRecent] = useState<readonly string[]>(readRecentModes)
  const quick = quickModes(modes, recent, active)
  useEffect(() => {
    setRecent((previous) => {
      if (previous[0] === active) return previous
      const next = [active, ...previous.filter((id) => id !== active)].slice(0, 8)
      storeRecentModes(next)
      return next
    })
  }, [active])

  if (modes.length < 2) return null

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.altKey || event.ctrlKey || event.metaKey || !(event.target instanceof HTMLButtonElement)) return
    const tabs = Array.from(event.currentTarget.querySelectorAll<HTMLButtonElement>('[role=tab]'))
    const index = tabs.indexOf(event.target)
    if (index < 0) return
    let next: number
    if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = tabs.length - 1
    else if (event.key === 'ArrowRight') next = (index + 1) % tabs.length
    else if (event.key === 'ArrowLeft') next = (index + tabs.length - 1) % tabs.length
    else return
    event.preventDefault()
    tabs[next]?.focus()
    tabs[next]?.click()
  }

  const current = modes.find((mode) => mode.id === active)

  return (
    <div className="db-modebar">
      <div className="db-menu-wrap" ref={menu.wrapRef}>
        <button
          ref={menu.triggerRef}
          type="button"
          className="db-tool-btn db-modebar-trigger"
          aria-haspopup="menu"
          aria-expanded={menu.open}
          aria-label={tr('Tất cả góc nhìn')}
          title={tr('Tất cả góc nhìn')}
          onClick={menu.toggle}
        >
          <Icon name={current?.icon ?? 'database'} size={14} />
          <span className="db-modebar-trigger-current">{current?.label()}</span>
          <span className="db-caret" aria-hidden="true">▾</span>
        </button>
        {menu.open && (
          <div className="db-export-menu db-modebar-menu" role="menu" aria-label={tr('Tất cả góc nhìn')} onKeyDown={menu.onMenuKeyDown}>
            {DB_MODE_GROUPS.map((group) => {
              const inGroup = modes.filter((mode) => mode.group === group.id)
              if (inGroup.length === 0) return null
              return (
                <div key={group.id} className="db-modebar-group" role="group" aria-label={group.label()} data-group={group.id}>
                  <span className="db-modebar-group-label" aria-hidden="true">
                    {group.label()}
                  </span>
                  {inGroup.map((mode) => (
                    <button
                      key={mode.id}
                      type="button"
                      role="menuitemradio"
                      className="db-export-item db-modebar-item"
                      aria-checked={mode.id === active}
                      aria-label={mode.label()}
                      title={mode.hint()}
                      onClick={() => {
                        menu.close()
                        onSelect(mode.id)
                      }}
                    >
                      <Icon name={mode.icon} size={14} />
                      <span className="db-modebar-item-text">
                        <span>{mode.label()}</span>
                        <small>{mode.hint()}</small>
                      </span>
                    </button>
                  ))}
                </div>
              )
            })}
          </div>
        )}
      </div>
      <div className="db-modebar-tabs" role="tablist" aria-label={tr('Chọn góc nhìn sơ đồ cơ sở dữ liệu')} onKeyDown={onKeyDown}>
        {quick.map((mode) => {
          const selected = mode.id === active
          return (
            <button
              key={mode.id}
              id={modeTabId(idBase, mode.id)}
              type="button"
              role="tab"
              className="db-modebar-tab"
              aria-selected={selected}
              aria-controls={modePanelId(idBase)}
              tabIndex={selected ? 0 : -1}
              title={mode.hint()}
              onClick={() => onSelect(mode.id)}
            >
              <Icon name={mode.icon} size={14} />
              <span>{mode.label()}</span>
            </button>
          )
        })}
      </div>
    </div>
  )
}
