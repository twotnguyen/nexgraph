// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest'
import type { DbColumn, DbConceptualModel, DbDependencyOrder, DbRelation, DbSchemaGraph, DbTable } from '@nexgraph/contracts/db-types'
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

// Ghi lại thuộc tính AutoFit nhận được: bảng thông tin nổi đè lên khung vẽ nên AutoFit phải biết phần bị che.
const autoFitProps = vi.hoisted(() => [] as { insetRight?: number; refit?: string }[])
vi.mock('../../shared/ui/AutoFit', () => ({
  AutoFit: (props: { insetRight?: number; refit?: string }) => {
    autoFitProps.push(props)
    return null
  }
}))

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

afterEach(() => {
  localStorage.clear()
  autoFitProps.length = 0
})

function col(table: string, name: string, order: number, over: Partial<DbColumn> = {}): DbColumn {
  return { id: `db:${table}.${name}`, name, data_type: 'text', is_pk: false, is_fk: false, is_unique: false, is_nullable: true, default_value: null, order, ...over }
}

function tbl(fullName: string, cols: (t: string) => DbColumn[]): DbTable {
  const [schema, name] = fullName.split('.')
  return {
    id: `db:${fullName}`,
    node_id: null,
    schema,
    name,
    full_name: fullName,
    kind: 'table',
    source: 'sql',
    file: 'db/schema.sql',
    line_start: 1,
    line_end: 4,
    description: null,
    columns: cols(fullName),
    indexes: [],
    has_cascade_in: false
  }
}

const User = tbl('public.User', (t) => [col(t, 'id', 0, { is_pk: true, is_nullable: false })])
const Order = tbl('public.Order', (t) => [col(t, 'id', 0, { is_pk: true, is_nullable: false }), col(t, 'userID', 1, { is_fk: true, is_nullable: false })])

const relation: DbRelation = {
  id: 'fk:public.Order.userID->public.User.id',
  source_table_id: 'db:public.Order',
  source_column_id: 'db:public.Order.userID',
  source_column_name: 'userID',
  target_table_id: 'db:public.User',
  target_column_id: 'db:public.User.id',
  target_column_name: 'id',
  constraint_name: null,
  on_delete: 'RESTRICT',
  on_update: 'NO ACTION',
  file: 'db/schema.sql',
  line: 2
}

const SCHEMA: DbSchemaGraph = {
  status: 'ready',
  schemas: ['public'],
  tables: [User, Order],
  relations: [relation],
  stats: { tables: 2, views: 0, columns: 3, foreign_keys: 1, cascade_edges: 0, sources_detected: ['sql'] }
}

const CONCEPTUAL: DbConceptualModel = {
  status: 'ready',
  entities: [
    { id: 'db:public.User', label: 'User', schema: 'public', full_name: 'public.User', kind: 'table', key: ['id'], attributes: [] },
    { id: 'db:public.Order', label: 'Order', schema: 'public', full_name: 'public.Order', kind: 'table', key: ['id'], attributes: [] }
  ],
  relationships: [],
  junctions: [],
  stats: { entities: 2, relationships: 0, junctions: 0, inferred: 0 }
}

const DEPENDENCY: DbDependencyOrder = {
  status: 'ready',
  tables: [
    { id: 'db:public.User', label: 'User', schema: 'public', full_name: 'public.User', kind: 'table', rank: 0, fan_in: 1, fan_out: 0, in_cycle: false, cycle: null, self_reference: false },
    { id: 'db:public.Order', label: 'Order', schema: 'public', full_name: 'public.Order', kind: 'table', rank: 1, fan_in: 0, fan_out: 1, in_cycle: false, cycle: null, self_reference: false }
  ],
  edges: [{ id: 'dep:Order>User', from: 'db:public.Order', to: 'db:public.User', columns: ['userID'], on_delete: ['RESTRICT'], in_cycle: false }],
  ranks: [['db:public.User'], ['db:public.Order']],
  create_order: ['db:public.User', 'db:public.Order'],
  drop_order: ['db:public.Order', 'db:public.User'],
  cycles: [],
  stats: { tables: 2, edges: 1, ranks: 2, cycles: 0, self_references: 0, views_skipped: 0 }
}

function mount(mode: string) {
  localStorage.setItem('nexgraph.db.mode:p1', mode)
  installNexgraph({
    database: {
      schema: vi.fn(async () => SCHEMA),
      diagnostics: vi.fn(async () => []),
      conceptual: vi.fn(async () => CONCEPTUAL),
      dependencyOrder: vi.fn(async () => DEPENDENCY)
    }
  })
  render(
    <div style={{ width: 1100, height: 700 }}>
      <DatabaseView projectId="p1" onOpenCode={() => {}} onOpenNode={() => {}} />
    </div>
  )
}

describe('căn khung sơ đồ khi Inspector mở', () => {
  // Bảng thông tin nổi không làm khung vẽ hẹp lại, và AutoFit ở chế độ `until-user-moves` để mức phóng người dùng chọn không bị phá.
  const cases: { mode: string; open: () => Promise<void> }[] = [
    {
      mode: 'physical',
      open: async () => {
        fireEvent.click(await screen.findByText('public.Order'))
      }
    },
    {
      mode: 'conceptual',
      open: async () => {
        fireEvent.click(await screen.findByText('Order'))
      }
    },
    {
      mode: 'dependency',
      open: async () => {
        await waitFor(() => expect(document.querySelector('.db-dep-node[data-table-id="db:public.Order"]')).not.toBeNull())
        fireEvent.click(document.querySelector('.db-dep-node[data-table-id="db:public.Order"]') as Element)
      }
    }
  ]

  for (const { mode, open } of cases) {
    it(`${mode}: mở bảng thông tin chỉ báo phần bị che cho AutoFit, không bật lại chế độ luôn vừa khung`, async () => {
      mount(mode)
      await open()
      await waitFor(() => expect(document.querySelector('.db-inspector')).not.toBeNull())
      await waitFor(() => expect(autoFitProps.length).toBeGreaterThan(1))
      expect(autoFitProps.every((props) => props.refit === 'until-user-moves')).toBe(true)
      expect(autoFitProps[0].insetRight).toBe(0)
      await waitFor(() => expect(autoFitProps.at(-1)?.insetRight).toBe(340))
      expect(document.querySelector('.db-inspector.is-floating')).not.toBeNull()
    })
  }
})
