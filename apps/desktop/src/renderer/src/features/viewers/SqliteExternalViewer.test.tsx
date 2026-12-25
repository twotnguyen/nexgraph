// @vitest-environment jsdom
import type { TabularInspectInput, TabularInspectResult } from '@nexgraph/contracts/m5-extensions'
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SqliteExternalViewer } from './SqliteExternalViewer'

afterEach(() => cleanup())

function makeResult(over: Partial<TabularInspectResult> = {}): TabularInspectResult {
  return {
    path: 'data/sample.sqlite',
    format: 'sqlite',
    snapshot_id: 'snap-1',
    columns: [
      { name: 'id', data_type: 'INTEGER', readable: true, max_cell_bytes: 64 },
      { name: 'title', data_type: 'TEXT', readable: true, max_cell_bytes: 1024 },
      { name: 'notes', data_type: 'TEXT', readable: true, max_cell_bytes: 1024 }
    ],
    readable_columns: ['id', 'title', 'notes'],
    rows: [
      { row_id: 'r1', cells: { id: 1, title: 'Mục A', notes: null } },
      { row_id: 'r2', cells: { id: 2, title: 'Mục B', notes: 'ghi chú' } }
    ],
    cell_byte_lengths: {
      id: [1, 1],
      title: [6, 6],
      notes: [0, 8]
    },
    byte_truncated: false,
    next_page_cursor: null,
    continuation: null,
    match_count: 2,
    ...over
  }
}

describe('SqliteExternalViewer', () => {
  it('hiển thị cờ chỉ đọc (trusted_schema = OFF · query_only = ON), chọn bảng từ danh sách, hiển thị schema và phân trang từ Engine', async () => {
    const onInspectTabular = vi.fn(async (_pid: string, input: TabularInspectInput) => {
      if (input.table === 'orders') {
        return makeResult({
          columns: [
            { name: 'order_id', data_type: 'INTEGER', readable: true },
            { name: 'total', data_type: 'REAL', readable: true }
          ],
          readable_columns: ['order_id', 'total'],
          rows: [{ row_id: 'o1', cells: { order_id: 99, total: 120.5 } }],
          cell_byte_lengths: { order_id: [2], total: [5] },
          match_count: 1
        })
      }
      if (input.offset === 2) {
        return makeResult({
          rows: [{ row_id: 'r3', cells: { id: 3, title: 'Mục C', notes: 'trang 2' } }],
          cell_byte_lengths: { id: [1], title: [6], notes: [7] },
          next_page_cursor: null,
          continuation: null,
          match_count: 3
        })
      }
      return makeResult({
        next_page_cursor: 'offset:2',
        continuation: 'offset:2',
        match_count: 3
      })
    })

    render(
      <SqliteExternalViewer
        projectId="p1"
        file="data/sample.sqlite"
        tables={['users', 'orders']}
        pageSize={2}
        onInspectTabular={onInspectTabular}
      />
    )

    expect(screen.getByText('chỉ đọc (trusted_schema = OFF · query_only = ON)')).toBeInTheDocument()
    await waitFor(() => expect(screen.getByText('Mục A')).toBeInTheDocument())
    expect(screen.getByText('NULL')).toBeInTheDocument()
    expect(screen.getByText(/Schema \(3 cột · 3 đọc được\)/)).toBeInTheDocument()

    // Sang trang sau dùng cursor trả về từ Engine
    fireEvent.click(screen.getByRole('button', { name: 'Trang sau' }))
    await waitFor(() => expect(screen.getByText('Mục C')).toBeInTheDocument())
    expect(onInspectTabular).toHaveBeenCalledWith(
      'p1',
      expect.objectContaining({ path: 'data/sample.sqlite', format: 'sqlite', table: 'users', offset: 2, cursor: 'offset:2', limit: 2 }),
      expect.any(AbortSignal)
    )

    // Đổi bảng từ danh sách bảng
    fireEvent.change(screen.getByLabelText('Chọn bảng SQLite'), { target: { value: 'orders' } })
    await waitFor(() => expect(screen.getByText('120.5')).toBeInTheDocument())
    expect(onInspectTabular).toHaveBeenLastCalledWith(
      'p1',
      expect.objectContaining({ table: 'orders', offset: 0 }),
      expect.any(AbortSignal)
    )
  })

  it('chặn sort và filter khi byte_truncated = true và hiển thị byte_truncated trên ô vượt trần', async () => {
    const onInspectTabular = vi.fn(async () =>
      makeResult({
        columns: [
          { name: 'id', data_type: 'INTEGER', readable: true, max_cell_bytes: 32 },
          { name: 'payload', data_type: 'TEXT', readable: true, max_cell_bytes: 10 }
        ],
        readable_columns: ['id', 'payload'],
        rows: [{ row_id: 'r1', cells: { id: 1, payload: '0123456789' } }],
        cell_byte_lengths: { id: [1], payload: [256] },
        byte_truncated: true,
        match_count: 1
      })
    )

    render(
      <SqliteExternalViewer
        projectId="p1"
        file="data/big.db"
        tables={['logs']}
        onInspectTabular={onInspectTabular}
      />
    )

    await waitFor(() => expect(screen.getByTestId('sev-byte-truncated-banner')).toBeInTheDocument())
    expect(screen.getByTestId('sev-byte-truncated-banner')).toHaveTextContent('byte_truncated')
    expect(screen.getByText(/byte_truncated \(256 B\)/)).toBeInTheDocument()

    expect(screen.getByRole('button', { name: 'id' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'payload' })).toBeDisabled()
    expect(screen.getByLabelText('Cột lọc SQLite')).toBeDisabled()
    expect(screen.getByLabelText('Giá trị lọc SQLite')).toBeDisabled()
    expect(screen.getByRole('button', { name: 'Lọc' })).toBeDisabled()
  })

  it('hiển thị role="alert" và chặn sort/filter khi error_code === "column-evaluation", không làm rò cột ẩn', async () => {
    const onInspectTabular = vi.fn(async () =>
      makeResult({
        columns: [
          { name: 'id', data_type: 'INTEGER', readable: true },
          { name: 'secret_blob', data_type: 'BLOB', readable: false, redacted_reason: 'exceeds_cell_limit' }
        ],
        readable_columns: ['id'],
        rows: [{ row_id: 'r1', cells: { id: 7, secret_blob: 'SHOULD_NOT_RENDER' } }],
        cell_byte_lengths: { id: [1] },
        error_code: 'column-evaluation',
        match_count: 1
      })
    )
    const onAskNex = vi.fn()

    render(
      <SqliteExternalViewer
        projectId="p1"
        file="data/secret.sqlite3"
        tables={['items']}
        onInspectTabular={onInspectTabular}
        onAskNex={onAskNex}
      />
    )

    const alert = await screen.findByTestId('sev-column-evaluation-alert')
    expect(alert).toHaveAttribute('role', 'alert')
    expect(alert).toHaveTextContent('column-evaluation')
    expect(alert).toHaveTextContent('id')
    expect(screen.queryByText('SHOULD_NOT_RENDER')).toBeNull()

    expect(screen.getByRole('button', { name: 'id' })).toBeDisabled()
    expect(screen.getByRole('button', { name: 'secret_blob' })).toBeDisabled()
    expect(screen.getByLabelText('Giá trị lọc SQLite')).toBeDisabled()
    expect(screen.getByLabelText('Chọn cột secret_blob cho Nex')).toBeDisabled()

    fireEvent.click(screen.getByRole('button', { name: 'Hỏi Nex' }))
    expect(onAskNex).toHaveBeenCalledOnce()
    expect(onAskNex.mock.calls[0]?.[0]).toMatchObject({
      file: 'data/secret.sqlite3',
      table: 'items',
      selectedColumns: ['id'],
      readOnly: true,
      trustedSchemaOff: true,
      rows: [{ row_id: 'r1', cells: { id: 7 } }]
    })
  })

  it('cho phép chọn tập cột đọc được khi bấm Hỏi Nex và bỏ cột không chọn', async () => {
    const onInspectTabular = vi.fn(async () => makeResult())
    const onAskNex = vi.fn()

    render(
      <SqliteExternalViewer
        projectId="p1"
        file="data/sample.sqlite"
        tables={['users']}
        onInspectTabular={onInspectTabular}
        onAskNex={onAskNex}
      />
    )

    await waitFor(() => expect(screen.getByText('Mục A')).toBeInTheDocument())
    fireEvent.click(screen.getByLabelText('Chọn cột notes cho Nex'))
    fireEvent.click(screen.getByRole('button', { name: 'Hỏi Nex' }))

    expect(onAskNex).toHaveBeenCalledOnce()
    const payload = onAskNex.mock.calls[0]?.[0]
    expect(payload.selectedColumns).toEqual(['id', 'title'])
    expect(payload.rows[0]?.cells).toEqual({ id: 1, title: 'Mục A' })
  })

  it('hiện banner role="alert" khi Engine lỗi và có nút Thử lại; huỷ yêu cầu đang chạy an toàn', async () => {
    let rejectFirst!: (err: Error) => void
    type InspectFn = NonNullable<Parameters<typeof SqliteExternalViewer>[0]['onInspectTabular']>
    const onInspectTabular = vi
      .fn<InspectFn>()
      .mockImplementationOnce(
        () =>
          new Promise((_res, rej) => {
            rejectFirst = rej
          })
      )
      .mockResolvedValueOnce(makeResult())

    const { container } = render(
      <SqliteExternalViewer
        projectId="p1"
        file="data/broken.sqlite"
        tables={['t1']}
        onInspectTabular={onInspectTabular}
      />
    )

    // Kiểm tra CSS bảo đảm minWidth: 0 và overflow-x: hidden cho bố cục 1440x900 & 1024x700
    const styleText = container.querySelector('style')?.textContent ?? ''
    expect(styleText).toContain('min-width: 0')
    expect(styleText).toContain('overflow-x: hidden')
    expect(styleText).toContain('var(--color-surface)')
    expect(styleText).toContain('var(--color-text)')

    rejectFirst(new Error('Không mở được SQLite ngoài'))
    const alert = await screen.findByRole('alert')
    expect(alert).toHaveTextContent('Không mở được SQLite ngoài')

    fireEvent.click(screen.getByRole('button', { name: 'Thử lại' }))
    await waitFor(() => expect(screen.getByText('Mục A')).toBeInTheDocument())
  })

  it('xếp cột header và cho phép badge chỉ đọc xuống dòng an toàn ở khung hẹp (~400px) để nút Tải lại không đè badge', async () => {
    const onInspectTabular = vi.fn(async () => makeResult())
    const { container } = render(
      <SqliteExternalViewer
        projectId="p1"
        file="data/narrow-layout-check.sqlite"
        tables={['users']}
        onInspectTabular={onInspectTabular}
      />
    )

    await waitFor(() => expect(screen.getByText('Mục A')).toBeInTheDocument())
    const styleText = container.querySelector('style')?.textContent ?? ''

    // Ở khung hẹp <= 600px (vd ~400px khi mở 2 thanh bên ở 1023x700), .sev-head xếp dọc với gap >= 8px
    expect(styleText).toMatch(/@container\s+sqlite-external-viewer\s+\(max-width:\s*600px\)/)
    expect(styleText).toContain('flex-direction: column;')
    expect(styleText).toContain('align-items: stretch;')
    expect(styleText).toContain('.sev-head-title,\n  .sev-head-actions')
    expect(styleText).toContain('width: 100%;')

    // Badge chỉ đọc cho phép xuống dòng an toàn trong vùng chứa, không tràn sang .sev-head-actions
    expect(styleText).toMatch(/\.sev-readonly-badge\s*\{[^}]*white-space:\s*normal;/)
    expect(styleText).toMatch(/\.sev-readonly-badge\s*\{[^}]*max-width:\s*100%;/)
    expect(styleText).toMatch(/\.sev-head-title\s*\{[^}]*max-width:\s*100%;/)
  })
})
