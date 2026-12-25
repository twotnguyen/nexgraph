// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { MAX_ROWS, TableViewer } from './TableViewer'

afterEach(() => cleanup())

const buffer = vi.hoisted(() => ({ text: null as string | null, notify: null as ((value: string | null) => void) | null }))
vi.mock('./modelBuffer', () => ({
  observeBuffer: (_projectId: string, _file: string, changed: (text: string | null) => void) => {
    buffer.notify = changed
    changed(buffer.text)
    return { edit: () => {}, dispose: () => { buffer.notify = null } }
  }
}))

const open = (file = 'data.csv', props: Partial<Parameters<typeof TableViewer>[0]> = {}) =>
  render(<TableViewer projectId="p1" file={file} onViewSource={() => {}} {...props} />)
const texts = (nodes: HTMLElement[]) => nodes.map((node) => node.textContent)
const dataRows = (count: number) => Array.from({ length: count }, (_, index) => `r${index}`).join('\n')

describe('TableViewer', () => {
  it('dòng đầu là tiêu đề; ô trong ngoặc kép giữ dấu phẩy và dấu ngoặc kép; cột # là dòng nguồn', () => {
    buffer.text = 'tên,địa chỉ,ghi chú\n"Nguyễn, Văn A","12 Lê Lợi, Q1","nói ""chào"""\nBình,,\n'
    open()
    expect(texts(screen.getAllByRole('columnheader'))).toEqual(['#', 'tên', 'địa chỉ', 'ghi chú'])
    expect(texts(screen.getAllByRole('cell'))).toEqual(['Nguyễn, Văn A', '12 Lê Lợi, Q1', 'nói "chào"', 'Bình', '', ''])
    expect(texts(screen.getAllByRole('rowheader'))).toEqual(['2', '3'])
  })

  it('ô xuống dòng làm bản ghi sau có số dòng nguồn đúng', () => {
    buffer.text = 'a,b\n"x\ny",1\nz,2'
    open()
    expect(texts(screen.getAllByRole('rowheader'))).toEqual(['2', '4'])
    expect(screen.getAllByRole('cell')[0]).toHaveAttribute('title', 'x\ny')
  })

  it('dòng thiếu cột được bù ô trống; cột không có tên hiện "Cột N"', () => {
    buffer.text = 'a,,c\n1\n1,2,3,4'
    open()
    expect(texts(screen.getAllByRole('columnheader'))).toEqual(['#', 'a', 'Cột 2', 'c', 'Cột 4'])
    const [short, long] = screen.getAllByRole('row').slice(1)
    expect(texts(within(short).getAllByRole('cell'))).toEqual(['1', '', '', ''])
    expect(texts(within(long).getAllByRole('cell'))).toEqual(['1', '2', '3', '4'])
  })

  it('TSV tách bằng tab, dấu phẩy là chữ thường', () => {
    buffer.text = 'a\tb,c\n1\t2'
    open('x.tsv')
    expect(texts(screen.getAllByRole('columnheader'))).toEqual(['#', 'a', 'b,c'])
  })

  it('cập nhật khi bộ đệm đổi, kể cả chưa lưu', () => {
    buffer.text = 'a,b\n1,2'
    open()
    act(() => { buffer.notify?.('a,b\n1,2\n3,4') })
    expect(texts(screen.getAllByRole('rowheader'))).toEqual(['2', '3'])
  })

  // [FLAKY-2]: `getAllByRole('rowheader')` tính cây accessibility trên 5.000 dòng, hai lần, từng quá 30 s trên
  // windows-latest (PR #82, run 47025448478). Đếm bằng selector đúng phần tử rowheader (`th[scope=row]`) thay vì
  // nới thời gian chờ; ca nhỏ phía trên vẫn kiểm vai trò bằng `getAllByRole`.
  it(`chỉ dựng ${MAX_ROWS} dòng dữ liệu và báo bị cắt khi còn nữa`, () => {
    const rowHeaders = (container: HTMLElement) => container.querySelectorAll('tbody th[scope="row"]')
    buffer.text = `h\n${dataRows(MAX_ROWS)}`
    const first = open()
    expect(rowHeaders(first.container)).toHaveLength(MAX_ROWS)
    expect(screen.queryByRole('status')).toBeNull()
    first.unmount()
    buffer.text = `h\n${dataRows(MAX_ROWS + 1)}\n`
    const second = open()
    expect(rowHeaders(second.container)).toHaveLength(MAX_ROWS)
    expect(rowHeaders(second.container)[MAX_ROWS - 1]).toHaveTextContent(String(MAX_ROWS + 1))
    expect(screen.getByRole('status')).toHaveTextContent(`Chỉ hiển thị ${MAX_ROWS} dòng dữ liệu đầu tiên`)
  }, 30_000)

  it('báo đang mở, không có dữ liệu hoặc lỗi nạp thay vì bảng trống', () => {
    buffer.text = null
    const { unmount } = open()
    expect(screen.getByText('Đang mở nội dung…')).toBeInTheDocument()
    unmount()
    buffer.text = '\n  \n'
    const second = open()
    expect(screen.getByText('Không có dữ liệu để hiển thị (tệp trống, quá lớn hoặc không phải văn bản).')).toBeInTheDocument()
    second.unmount()
    buffer.text = null
    open('data.csv', { loadError: 'Không đọc được tệp' })
    expect(screen.getByRole('alert')).toHaveTextContent('Không đọc được tệp')
  })

  it('nút Mã nguồn quay lại trình soạn thảo', () => {
    buffer.text = 'a\n1'
    const onViewSource = vi.fn()
    open('data.csv', { onViewSource })
    fireEvent.click(screen.getByRole('button', { name: 'Xem mã nguồn' }))
    expect(onViewSource).toHaveBeenCalledOnce()
  })

  it('sắp xếp đảo thứ tự vẫn giữ số dòng vật lý [1, 2, 4] và bấm hàng 4 gọi onOpenLine(4)', () => {
    buffer.text = 'ten,diem\n"alpha\ndong3",10\nzeta,20'
    const onOpenLine = vi.fn()
    open('data.csv', { onOpenLine })
    expect(texts(screen.getAllByRole('rowheader'))).toEqual(['2', '4'])

    // Sắp xếp tăng rồi giảm theo cột "ten" -> "zeta" (dòng 4) lên đầu.
    const sortBtn = screen.getByRole('button', { name: 'ten' })
    fireEvent.click(sortBtn)
    fireEvent.click(sortBtn)
    expect(texts(screen.getAllByRole('rowheader'))).toEqual(['4', '2'])

    fireEvent.click(screen.getByRole('button', { name: '4' }))
    expect(onOpenLine).toHaveBeenCalledWith(4)
  })

  it('hỗ trợ phân trang và lọc theo cột đọc được', () => {
    buffer.text = 'id,nhom\n1,alpha\n2,beta\n3,alpha\n4,gamma\n5,alpha\n'
    open('data.csv', { pageSize: 2 })
    expect(texts(screen.getAllByRole('rowheader'))).toEqual(['2', '3'])
    expect(screen.getByTestId('tv-match-count')).toHaveTextContent('1–2 / 5')

    fireEvent.click(screen.getByRole('button', { name: 'Trang sau' }))
    expect(texts(screen.getAllByRole('rowheader'))).toEqual(['4', '5'])
    expect(screen.getByTestId('tv-match-count')).toHaveTextContent('3–4 / 5')

    fireEvent.change(screen.getByLabelText('Cột lọc'), { target: { value: '1' } })
    fireEvent.change(screen.getByLabelText('Giá trị lọc'), { target: { value: 'alpha' } })
    expect(texts(screen.getAllByRole('rowheader'))).toEqual(['2', '4'])
    expect(screen.getByTestId('tv-match-count')).toHaveTextContent('1–2 / 3')
  })

  it('hiển thị byte_truncated rõ ràng trên ô bị cắt và vô hiệu hoá sort/filter trên cột không đủ dữ liệu', () => {
    buffer.text = 'id,noi_dung,bi_mat\n1,"0123456789ABCDEF0123456789",secret1\n2,ngan,secret2'
    const onAskNex = vi.fn()
    open('data.csv', { maxCellBytes: 10, blockedColumns: ['bi_mat'], onAskNex })

    expect(screen.getByTestId('tv-byte-truncated-banner')).toHaveTextContent('byte_truncated')
    const truncatedCell = screen.getAllByRole('cell').find((td) => td.getAttribute('data-byte-truncated') === 'true')
    expect(truncatedCell).toBeDefined()
    expect(truncatedCell).toHaveTextContent('byte_truncated')

    // Cột "noi_dung" bị byte_truncated và cột "bi_mat" bị chặn đều phải vô hiệu hoá sort & filter.
    expect(screen.getByRole('button', { name: 'noi_dung' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'bi_mat' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'id' })).toBeEnabled()

    const filterSelect = screen.getByLabelText('Cột lọc') as HTMLSelectElement
    const options = Array.from(filterSelect.options)
    expect(options[1]?.disabled).toBe(true)
    expect(options[2]?.disabled).toBe(true)

    fireEvent.click(screen.getByRole('button', { name: 'Hỏi Nex' }))
    expect(onAskNex).toHaveBeenCalledOnce()
    expect(onAskNex.mock.calls[0]?.[0].columns).toEqual(['id'])
    expect(onAskNex.mock.calls[0]?.[0].rows[0]?.cells).toEqual({ id: '1' })
  })
})
