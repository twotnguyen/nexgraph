import type { KeyboardEvent } from 'react'
import { tr } from '../../i18n/strings'
import { Icon } from '../../shared/ui/icons'
import { DB_MODE_GROUPS, type DbModeBarItem } from './dbModes'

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
 * Thanh chọn góc nhìn của thẻ Cơ sở dữ liệu: các tab chia thành nhóm (Cấu trúc / Hành vi & mã nguồn / Tài liệu).
 * Điều hướng bằng phím mũi tên, Home, End như `WorkspaceTabBar`. Chỉ vẽ khi có từ hai chế độ trở lên.
 */
export function DbModeBar<T extends string>({ idBase, modes, active, onSelect }: DbModeBarProps<T>) {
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

  return (
    <div
      className="db-modebar"
      role="tablist"
      aria-label={tr('Chọn góc nhìn sơ đồ cơ sở dữ liệu')}
      onKeyDown={onKeyDown}
    >
      {DB_MODE_GROUPS.map((group) => {
        const inGroup = modes.filter((mode) => mode.group === group.id)
        if (inGroup.length === 0) return null
        return (
          <div key={group.id} className="db-modebar-group" data-group={group.id}>
            <span className="db-modebar-group-label" aria-hidden="true">
              {group.label()}
            </span>
            <div className="db-modebar-tabs">
              {inGroup.map((mode) => {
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
      })}
    </div>
  )
}
