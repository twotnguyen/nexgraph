// @vitest-environment jsdom
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../../shared/lib/locale'
import { DbModeBar, modePanelId, modeTabId } from './DbModeBar'
import type { DbModeBarItem } from './dbModes'

afterEach(() => setLocale('vi'))

type FakeId = 'a' | 'b' | 'c'

const mk = (id: FakeId, group: DbModeBarItem<FakeId>['group'], label: string): DbModeBarItem<FakeId> => ({
  id,
  group,
  icon: 'database',
  label: () => label,
  hint: () => `Dùng khi: ${label}`
})

const MODES: DbModeBarItem<FakeId>[] = [
  mk('a', 'structure', 'Sơ đồ A'),
  mk('b', 'structure', 'Sơ đồ B'),
  mk('c', 'docs', 'Sơ đồ C')
]

function setup(active: FakeId = 'a', modes: readonly DbModeBarItem<FakeId>[] = MODES) {
  const onSelect = vi.fn()
  const view = render(<DbModeBar idBase="db-test" modes={modes} active={active} onSelect={onSelect} />)
  return { onSelect, ...view }
}

describe('DbModeBar', () => {
  it('không vẽ gì khi chỉ có 0 hoặc 1 chế độ (giữ nguyên giao diện hiện tại)', () => {
    const none = setup('a', [])
    expect(none.container).toBeEmptyDOMElement()
    none.unmount()
    const one = setup('a', [MODES[0]])
    expect(one.container).toBeEmptyDOMElement()
  })

  it('là tablist có tên, mỗi chế độ là một tab với aria-selected, aria-controls và gợi ý', () => {
    setup('b')
    const list = screen.getByRole('tablist', { name: 'Chọn góc nhìn sơ đồ cơ sở dữ liệu' })
    const tabs = within(list).getAllByRole('tab')
    expect(tabs.map((t) => t.textContent)).toEqual(['Sơ đồ A', 'Sơ đồ B', 'Sơ đồ C'])
    expect(tabs.map((t) => t.getAttribute('aria-selected'))).toEqual(['false', 'true', 'false'])
    expect(tabs.map((t) => t.getAttribute('tabindex'))).toEqual(['-1', '0', '-1'])
    expect(tabs[0]).toHaveAttribute('id', modeTabId('db-test', 'a'))
    expect(tabs[0]).toHaveAttribute('aria-controls', modePanelId('db-test'))
    expect(tabs[0]).toHaveAttribute('title', 'Dùng khi: Sơ đồ A')
    expect(tabs[0].querySelector('svg')).not.toBeNull()
  })

  it('chia nhóm theo thứ tự cố định và bỏ nhóm rỗng', () => {
    const { container } = setup()
    const labels = Array.from(container.querySelectorAll('.db-modebar-group-label')).map((el) => el.textContent)
    // 'behavior' không có chế độ nào nên không hiện nhãn nhóm.
    expect(labels).toEqual(['Cấu trúc', 'Tài liệu'])
    const groups = Array.from(container.querySelectorAll('.db-modebar-group'))
    expect(groups.map((g) => g.querySelectorAll('[role=tab]').length)).toEqual([2, 1])
  })

  it('bấm vào một tab gọi onSelect với id chế độ', async () => {
    const { onSelect } = setup('a')
    await userEvent.click(screen.getByRole('tab', { name: 'Sơ đồ C' }))
    expect(onSelect).toHaveBeenCalledWith('c')
  })

  it('mũi tên, Home, End di chuyển tiêu điểm và chọn; mũi tên đi vòng', async () => {
    const { onSelect } = setup('a')
    screen.getByRole('tab', { name: 'Sơ đồ A' }).focus()

    await userEvent.keyboard('{ArrowRight}')
    expect(onSelect).toHaveBeenLastCalledWith('b')
    expect(screen.getByRole('tab', { name: 'Sơ đồ B' })).toHaveFocus()

    await userEvent.keyboard('{End}')
    expect(onSelect).toHaveBeenLastCalledWith('c')
    expect(screen.getByRole('tab', { name: 'Sơ đồ C' })).toHaveFocus()

    await userEvent.keyboard('{ArrowRight}')
    expect(onSelect).toHaveBeenLastCalledWith('a')

    await userEvent.keyboard('{ArrowLeft}')
    expect(onSelect).toHaveBeenLastCalledWith('c')

    await userEvent.keyboard('{Home}')
    expect(onSelect).toHaveBeenLastCalledWith('a')
    expect(onSelect).toHaveBeenCalledTimes(5)
  })

  it('phím có Ctrl/Alt/Meta không bị chặn (để phím tắt của app hoạt động)', async () => {
    const { onSelect } = setup('a')
    screen.getByRole('tab', { name: 'Sơ đồ A' }).focus()
    await userEvent.keyboard('{Control>}{ArrowRight}{/Control}')
    expect(onSelect).not.toHaveBeenCalled()
  })

  it('đổi theo ngôn ngữ: nhãn nhóm và tên tablist sang tiếng Anh', () => {
    setLocale('en')
    const { container } = setup()
    expect(screen.getByRole('tablist', { name: 'Choose a database diagram view' })).toBeInTheDocument()
    const labels = Array.from(container.querySelectorAll('.db-modebar-group-label')).map((el) => el.textContent)
    expect(labels).toEqual(['Structure', 'Documentation'])
  })
})
