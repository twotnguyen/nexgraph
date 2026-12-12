// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { DbSchemaGraph, DbTable } from '@nexgraph/contracts/db-types'
import { installNexgraph } from '../../test-utils'

// ELK chạy trong jsdom bằng bố cục tất định (cùng cách với DatabaseView.test.tsx).
vi.mock('../../shared/lib/elkWorker', () => ({
  runElkLayout: async (graph: { children?: { id: string; width?: number; height?: number; children?: { id: string; width?: number; height?: number }[] }[] }) => {
    let x = 24
    const children = (graph.children ?? []).map((child) => {
      const w = child.width ?? 260
      const h = child.height ?? 140
      const kids = (child.children ?? []).map((k, i) => ({ ...k, x: 24, y: 40 + i * 172, width: k.width ?? 260, height: k.height ?? 140 }))
      const laid = { ...child, x, y: 24, width: w + 48, height: h + 80, children: kids }
      x += w + 144
      return laid
    })
    return { ...graph, children }
  }
}))

// Thanh chế độ chỉ hiện khi có từ hai chế độ; thêm một chế độ giả để kiểm tra đường nối thật của vỏ.
vi.mock('./dbModes', async (importOriginal) => {
  const original = await importOriginal<typeof import('./dbModes')>()
  return {
    ...original,
    DB_MODES: [
      ...original.DB_MODES,
      { id: 'ghost', group: 'docs', icon: 'database', label: () => 'Chế độ thử', hint: () => 'Dùng khi: kiểm thử' }
    ]
  }
})

import { DatabaseView } from './DatabaseView'

beforeAll(() => {
  class RO {
    observe() {}
    unobserve() {}
    disconnect() {}
  }
  vi.stubGlobal('ResizeObserver', RO)
  vi.stubGlobal('DOMMatrixReadOnly', class { m22 = 1 })
})

afterEach(() => localStorage.clear())

const usersTable: DbTable = {
  id: 'db:public.users',
  node_id: 'db/schema.sql::users#table',
  schema: 'public',
  name: 'users',
  full_name: 'public.users',
  kind: 'table',
  source: 'sql',
  file: 'db/schema.sql',
  line_start: 1,
  line_end: 5,
  description: null,
  columns: [
    {
      id: 'db:public.users.id',
      name: 'id',
      data_type: 'uuid',
      is_pk: true,
      is_fk: false,
      is_unique: false,
      is_nullable: false,
      default_value: null,
      order: 0
    }
  ],
  indexes: [],
  has_cascade_in: false
}

const SCHEMA: DbSchemaGraph = {
  status: 'ready',
  schemas: ['public'],
  tables: [usersTable],
  relations: [],
  stats: { tables: 1, views: 0, columns: 1, foreign_keys: 0, cascade_edges: 0, sources_detected: ['sql'] }
}

function mount(projectId: string) {
  installNexgraph({ database: { schema: vi.fn(async () => SCHEMA), diagnostics: vi.fn(async () => []) } })
  return render(
    <div style={{ width: 1100, height: 700 }}>
      <DatabaseView projectId={projectId} onOpenCode={() => {}} onOpenNode={() => {}} />
    </div>
  )
}

describe('DatabaseView: thanh chọn góc nhìn', () => {
  it('có từ hai chế độ thì hiện thanh trên toolbar; ERD vật lý là mặc định và vùng nội dung là tabpanel của tab đó', async () => {
    mount('p1')
    const tablist = await screen.findByRole('tablist', { name: 'Chọn góc nhìn sơ đồ cơ sở dữ liệu' })
    const physical = screen.getByRole('tab', { name: 'ERD vật lý' })
    expect(physical).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tab', { name: 'Chế độ thử' })).toHaveAttribute('aria-selected', 'false')

    // Thanh nằm trên toolbar (thứ tự DOM) và ERD hiện đã dựng.
    const toolbar = screen.getByRole('toolbar', { name: 'Công cụ sơ đồ cơ sở dữ liệu' })
    expect(tablist.compareDocumentPosition(toolbar) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy()
    expect(await screen.findByText('public.users')).toBeInTheDocument()

    const panel = screen.getByRole('tabpanel')
    expect(panel).toHaveAttribute('id', physical.getAttribute('aria-controls'))
    expect(panel).toHaveAttribute('aria-labelledby', physical.id)
  })

  it('đổi chế độ cập nhật tab, thay nội dung và được nhớ riêng theo từng dự án', async () => {
    const first = mount('p1')
    await screen.findByText('public.users')

    await userEvent.click(screen.getByRole('tab', { name: 'Chế độ thử' }))
    expect(screen.getByRole('tab', { name: 'Chế độ thử' })).toHaveAttribute('aria-selected', 'true')
    expect(screen.getByRole('tabpanel')).toHaveAttribute('aria-labelledby', screen.getByRole('tab', { name: 'Chế độ thử' }).id)
    expect(screen.queryByText('public.users')).toBeNull()
    expect(localStorage.getItem('nexgraph.db.mode:p1')).toBe('ghost')
    first.unmount()

    // Mở lại cùng dự án: khôi phục chế độ đã chọn.
    const again = mount('p1')
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Chế độ thử' })).toHaveAttribute('aria-selected', 'true'))
    again.unmount()

    // Dự án khác chưa chọn gì: quay về ERD vật lý.
    mount('p2')
    expect(await screen.findByText('public.users')).toBeInTheDocument()
    expect(screen.getByRole('tab', { name: 'ERD vật lý' })).toHaveAttribute('aria-selected', 'true')
  })

  it('đổi dự án trong cùng một vỏ thì đọc lại chế độ đã nhớ của dự án mới', async () => {
    localStorage.setItem('nexgraph.db.mode:p2', 'ghost')
    installNexgraph({ database: { schema: vi.fn(async () => SCHEMA), diagnostics: vi.fn(async () => []) } })
    const view = render(<DatabaseView projectId="p1" onOpenCode={() => {}} onOpenNode={() => {}} />)
    expect(await screen.findByText('public.users')).toBeInTheDocument()

    view.rerender(<DatabaseView projectId="p2" onOpenCode={() => {}} onOpenNode={() => {}} />)
    await waitFor(() => expect(screen.getByRole('tab', { name: 'Chế độ thử' })).toHaveAttribute('aria-selected', 'true'))
  })
})
