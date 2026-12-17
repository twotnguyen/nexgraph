// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { DbDfd, DbDfdLevel } from '@nexgraph/contracts/db-types'
import type { DbAnnotation } from '@nexgraph/contracts/db-types'
import { installNexgraph } from '../../../test-utils'
import { DbAnnotationsProvider } from '../lib/dbAnnotations'
import { decorateDfd } from '../lib/dfdDisplay'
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

describe('DfdMode: số hiệu, tên và tác nhân', () => {
  function mountWithNotes(initial: DbAnnotation[]) {
    let notes = initial
    const setAnnotation = vi.fn(async (_pid: string, kind: DbAnnotation['kind'], key: string, value: string) => {
      notes = [...notes.filter((n) => n.kind !== kind || n.key !== key), ...(value ? [{ kind, key, value, updated_at: 1 }] : [])]
      return notes
    })
    installNexgraph({ database: { dfd: vi.fn(async () => sampleDfd()), annotations: vi.fn(async () => notes), setAnnotation } })
    render(
      <DbAnnotationsProvider projectId="p1">
        <DfdMode
          projectId="p1"
          refreshKey={0}
          visibleTableIds={ALL_TABLES}
          selectedTableId={null}
          onSelectTable={() => {}}
          onOpenCode={() => {}}
          onResetFilters={() => {}}
          level={1}
          processId={null}
          onLevelChange={() => {}}
        />
      </DbAnnotationsProvider>
    )
    return { setAnnotation }
  }

  it('đánh số tiến trình theo thứ tự engine và kho theo tên bảng; mức 2 lấy số của tiến trình cha', () => {
    const none = () => undefined
    const level1 = sampleDfd()
    const first = decorateDfd(level1, null, none)
    expect(level1.processes.map((p) => first.processNumber.get(p.id))).toEqual(level1.processes.map((_p, i) => `${i + 1}.0`))
    expect(first.storeNumber.get('db:public.audit_log')).toBe('D1')
    expect(first.storeNumber.get('db:public.customers')).toBe('D2')
    expect(first.storeNumber.get('db:public.orders')).toBe('D3')

    const level2 = sampleDfdLevel2()
    const parentNo = level1.processes.findIndex((p) => p.id === level2.parent?.id) + 1
    const second = decorateDfd(level2, level1, none)
    expect(level2.processes.map((p) => second.processNumber.get(p.id))).toEqual(level2.processes.map((_p, i) => `${parentNo}.${i + 1}`))
  })

  it('gán tác nhân cho một tiến trình tách cạnh vào sang tác nhân đó', () => {
    const dfd = sampleDfd()
    const target = dfd.entries[0].to
    const out = decorateDfd(dfd, null, (kind, key) => (kind === 'dfd_actor' && key === target ? 'Khách hàng' : undefined))
    expect(out.dfd.entries.filter((e) => e.to === target).every((e) => e.from === 'actor:Khách hàng')).toBe(true)
    expect(out.dfd.externals.some((e) => e.id === 'actor:Khách hàng')).toBe(true)
    expect(dfd.externals.some((e) => e.id === 'actor:Khách hàng')).toBe(false)
  })

  it('tên đã lưu hiện trên sơ đồ kèm số hiệu', async () => {
    const id = sampleDfd().processes[0].id
    mountWithNotes([{ kind: 'dfd_label', key: id, value: 'Bán hàng', updated_at: 1 }])
    const svg = (await screen.findByRole('group', { name: /2 tiến trình, 3 kho dữ liệu/ })) as unknown as HTMLElement
    expect(await within(svg).findByText('1.0 Bán hàng')).toBeInTheDocument()
    expect(within(svg).getByText('D1')).toBeInTheDocument()
  })

  it('nhấp đúp một tiến trình để đổi tên và gán tác nhân, lưu qua chú thích', async () => {
    const id = sampleDfd().processes[0].id
    const { setAnnotation } = mountWithNotes([])
    const svg = (await screen.findByRole('group', { name: /2 tiến trình, 3 kho dữ liệu/ })) as unknown as HTMLElement
    const node = within(svg).getAllByRole('button').find((b) => b.hasAttribute('aria-pressed') && b.querySelector('title')?.textContent?.startsWith('1.0 '))
    if (!node) throw new Error('thiếu tiến trình 1.0')
    fireEvent.doubleClick(node)
    fireEvent.change(screen.getByLabelText('Tên tiến trình'), { target: { value: 'Bán hàng' } })
    fireEvent.change(screen.getByLabelText('Tác nhân kích hoạt tiến trình này'), { target: { value: 'Khách hàng' } })
    fireEvent.click(screen.getByRole('button', { name: 'Lưu' }))
    await waitFor(() => expect(setAnnotation).toHaveBeenCalledWith('p1', 'dfd_actor', id, 'Khách hàng'))
    expect(setAnnotation).toHaveBeenCalledWith('p1', 'dfd_label', id, 'Bán hàng')
    expect(await within(svg).findByText('1.0 Bán hàng')).toBeInTheDocument()
    expect(within(svg).getByText('tác nhân bạn đặt')).toBeInTheDocument()
  })

  it('nhấp đúp tác nhân suy ra để đổi tên nó', async () => {
    const ext = sampleDfd().externals[0]
    const { setAnnotation } = mountWithNotes([])
    const svg = (await screen.findByRole('group', { name: /2 tiến trình, 3 kho dữ liệu/ })) as unknown as HTMLElement
    fireEvent.doubleClick(within(svg).getAllByRole('button', { name: /^Đổi tên tác nhân/ })[0])
    fireEvent.change(screen.getByLabelText('Tên tác nhân'), { target: { value: 'Quản trị viên' } })
    fireEvent.click(screen.getByRole('button', { name: 'Lưu' }))
    await waitFor(() => expect(setAnnotation).toHaveBeenCalledWith('p1', 'dfd_label', ext.id, 'Quản trị viên'))
    expect(await within(svg).findByRole('button', { name: 'Đổi tên tác nhân Quản trị viên' })).toBeInTheDocument()
  })
})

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

  it('vẽ toàn bộ đường cong cạnh trước lớp thẻ nhãn CRUD để đường sau không cắt đè lên nhãn trước', async () => {
    mount(sampleDfd())
    const svg = await screen.findByRole('group', { name: /2 tiến trình, 3 kho dữ liệu/ })
    const paths = [...svg.querySelectorAll('.db-dfd-edge-path')]
    const badges = [...svg.querySelectorAll('.db-dfd-edge')]
    expect(paths.length).toBeGreaterThan(1)
    expect(badges).toHaveLength(paths.length)
    const lastPath = paths[paths.length - 1]
    const firstBadge = badges[0]
    expect(lastPath.compareDocumentPosition(firstBadge) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
  })
})
