// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DbDfd, DbDfdLevel } from '@nexgraph/contracts/db-types'
import { installNexgraph } from '../../../test-utils'
import { sampleDfd, sampleDfdLevel0, sampleDfdLevel2 } from '../lib/flowFixtures'
import { DfdMode, type DfdModeProps } from './DfdMode'

afterEach(() => localStorage.clear())

const ALL_TABLES = new Set(['db:public.orders', 'db:public.customers', 'db:public.audit_log'])

function mount(dfd: DbDfd | Error, over: Partial<DfdModeProps> = {}) {
  const dfdCall = vi.fn(async (_pid: string, _level?: DbDfdLevel, _process?: string) => {
    if (dfd instanceof Error) throw dfd
    return dfd
  })
  installNexgraph({ database: { dfd: dfdCall } })
  const props: DfdModeProps = {
    projectId: 'p1',
    refreshKey: 0,
    visibleTableIds: ALL_TABLES,
    selectedTableId: null,
    onSelectTable: vi.fn(),
    onOpenCode: vi.fn(),
    onResetFilters: vi.fn(),
    level: 1,
    processId: null,
    onLevelChange: vi.fn(),
    ...over
  }
  render(<DfdMode {...props} />)
  return { dfdCall, props }
}

describe('DfdMode: mức DFD', () => {
  it('mức 2 mà không có tiến trình cha thì vẽ như mức 1 và gọi engine như mức 1', async () => {
    const { dfdCall } = mount(sampleDfd(), { level: 2, processId: null })
    await screen.findByRole('group', { name: /2 tiến trình, 3 kho dữ liệu/ })
    expect(dfdCall).toHaveBeenCalledWith('p1')
    expect(screen.getByRole('button', { name: /Mức 1 · Tiến trình/ })).toHaveAttribute('aria-pressed', 'true')
    expect(screen.getByRole('button', { name: /Mức 2 · Điểm vào/ })).toBeDisabled()
    expect(screen.queryByRole('navigation', { name: 'Đường dẫn mức DFD' })).toBeNull()
  })

  it('mức 2 có tiến trình cha thì xin đúng mức và tiến trình, hiện đường dẫn', async () => {
    const { dfdCall } = mount(sampleDfdLevel2(), { level: 2, processId: 'proc:block:api' })
    await screen.findByRole('group', { name: /2 tiến trình, 2 kho dữ liệu/ })
    expect(dfdCall).toHaveBeenCalledWith('p1', 2, 'proc:block:api')
    expect(screen.getByRole('navigation', { name: 'Đường dẫn mức DFD' })).toHaveTextContent('api')
  })

  it('mức 0: bấm kho "cả CSDL" hay tiến trình "cả hệ thống" không chọn gì và không mở Inspector', async () => {
    const { props } = mount(sampleDfdLevel0(), { level: 0 })
    const svg = (await screen.findByRole('group', { name: /1 tiến trình, 1 kho dữ liệu/ })) as unknown as HTMLElement
    const store = within(svg).getByRole('img', { name: 'Kho dữ liệu Cơ sở dữ liệu (3 bảng)' })
    const system = within(svg).getByRole('img', { name: 'Hệ thống — 4 luồng' })
    fireEvent.click(store)
    fireEvent.keyDown(store, { key: 'Enter' })
    fireEvent.click(system)
    fireEvent.keyDown(system, { key: 'Enter' })
    expect(props.onSelectTable).not.toHaveBeenCalled()
    expect(system).not.toHaveAttribute('aria-pressed')
    expect(within(svg).queryByRole('button')).toBeNull()
    expect(screen.queryByRole('region', { name: 'Các luồng dữ liệu của tiến trình đang chọn' })).toBeNull()
  })

  it('mức 0 gọi engine với level 0, chữ trong bản văn bản nêu cả CSDL và đếm bảng thật', async () => {
    const { dfdCall } = mount(sampleDfdLevel0(), { level: 0 })
    await screen.findByRole('group', { name: /1 tiến trình, 1 kho dữ liệu/ })
    expect(dfdCall).toHaveBeenCalledWith('p1', 0)
    const text = document.querySelector('.db-dfd-text')?.textContent ?? ''
    expect(text).toContain('Hệ thống')
    expect(text).toContain('đọc (R): Cơ sở dữ liệu (3 bảng)')
    expect(text).toContain('tạo + sửa (C U): Cơ sở dữ liệu (3 bảng)')
  })

  it('chuyển mức bằng nút: mức 0 và mức 1 không kèm tiến trình, mức 2 kèm tiến trình đang chọn', async () => {
    const { props } = mount(sampleDfd())
    const svg = (await screen.findByRole('group', { name: /2 tiến trình, 3 kho dữ liệu/ })) as unknown as HTMLElement
    fireEvent.click(screen.getByRole('button', { name: /Mức 0 · Ngữ cảnh/ }))
    expect(props.onLevelChange).toHaveBeenLastCalledWith(0)
    fireEvent.click(within(svg).getByRole('button', { name: /jobs — 1 luồng/ }))
    fireEvent.click(screen.getByRole('button', { name: /Mức 2 · Điểm vào/ }))
    expect(props.onLevelChange).toHaveBeenLastCalledWith(2, 'proc:dir:jobs')
    fireEvent.click(screen.getByRole('button', { name: 'Chia nhỏ thành điểm vào (mức 2)' }))
    expect(props.onLevelChange).toHaveBeenLastCalledWith(2, 'proc:dir:jobs')
  })

  it('mức 2 lỗi tải thì báo về mức 1 đúng một lần; mức 1 lỗi tải thì giữ thông báo lỗi', async () => {
    const { props } = mount(new Error('unknown_process'), { level: 2, processId: 'proc:gone' })
    await waitFor(() => expect(props.onLevelChange).toHaveBeenCalledWith(1))
    expect(props.onLevelChange).toHaveBeenCalledTimes(1)
  })

  it('lỗi tải ở mức 1 không đổi mức', async () => {
    const { props } = mount(new Error('engine lỗi'))
    expect(await screen.findByRole('alert')).toHaveTextContent('engine lỗi')
    expect(props.onLevelChange).not.toHaveBeenCalled()
  })
})
