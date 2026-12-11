import ELK from 'elkjs/lib/elk.bundled.js'
import { describe, expect, it } from 'vitest'
import type { DbColumn, DbRelation, DbTable } from '@nexgraph/contracts/db-types'
import {
  buildDbFlowElements,
  columnChips,
  computeDbEdgeAnchors,
  DB_HEADER_H,
  DB_INDEX_BOTTOM_PAD,
  DB_INDEX_HEADER_H,
  DB_INDEX_ROW_H,
  DB_MAX_TABLE_W,
  DB_MIN_TABLE_W,
  DB_MORE_ROW_H,
  DB_ROW_H,
  layoutDbSchema,
  measureTableBox
} from './dbElkLayout'

const elk = new ELK()
const runner = (graph: Parameters<typeof elk.layout>[0]) => elk.layout(graph)

const col = (tableId: string, name: string, order: number, over: Partial<DbColumn> = {}): DbColumn => ({
  id: `${tableId}.${name}`,
  name,
  data_type: 'uuid',
  is_pk: false,
  is_fk: false,
  is_unique: false,
  is_nullable: false,
  default_value: null,
  order,
  ...over
})

const table = (schema: string, name: string, columns: DbColumn[], over: Partial<DbTable> = {}): DbTable => ({
  id: `db:${schema}.${name}`,
  node_id: `sql:${schema}.${name}#table`,
  schema,
  name,
  full_name: `${schema}.${name}`,
  kind: 'table',
  source: 'sql',
  file: 'db/schema.sql',
  line_start: 1,
  line_end: 20,
  description: null,
  columns,
  indexes: [],
  has_cascade_in: false,
  ...over
})

describe('dbElkLayout', () => {
  it('tính chiều rộng động trong [250, 360], chiều cao chính xác và hỗ trợ chip PK+FK cho junction table', () => {
    const id = 'db:public.order_tags'
    const pkFk = col(id, 'order_id', 0, { is_pk: true, is_fk: true })
    expect(columnChips(pkFk)).toEqual(['PK', 'FK'])

    const cols = Array.from({ length: 11 }, (_, i) =>
      col(id, i === 0 ? 'order_id' : i === 1 ? 'tag_id' : `attr_${i}`, i, {
        is_pk: i < 2,
        is_fk: i < 2,
        data_type: i === 2 ? 'numeric(12,2)' : 'text'
      })
    )
    const t = table('public', 'order_tags', cols, {
      indexes: [
        { name: 'idx_order_tags_order_id', columns: ['order_id'], is_unique: false },
        { name: 'uq_order_tags_pair', columns: ['order_id', 'tag_id'], is_unique: true }
      ]
    })

    const collapsed = measureTableBox(t, false)
    expect(collapsed.width).toBeGreaterThanOrEqual(DB_MIN_TABLE_W)
    expect(collapsed.width).toBeLessThanOrEqual(DB_MAX_TABLE_W)
    expect(collapsed.visibleColumns).toHaveLength(8)
    expect(collapsed.hiddenColumnCount).toBe(3)
    expect(collapsed.columnRowY[pkFk.id]).toBe(DB_HEADER_H + DB_ROW_H / 2)
    expect(collapsed.height).toBe(
      DB_HEADER_H + 8 * DB_ROW_H + DB_MORE_ROW_H + 1 + DB_INDEX_HEADER_H + 2 * DB_INDEX_ROW_H + DB_INDEX_BOTTOM_PAD
    )

    const expanded = measureTableBox(t, true)
    expect(expanded.visibleColumns).toHaveLength(11)
    expect(expanded.hiddenColumnCount).toBe(0)
    expect(expanded.height).toBe(
      DB_HEADER_H + 11 * DB_ROW_H + DB_MORE_ROW_H + 1 + DB_INDEX_HEADER_H + 2 * DB_INDEX_ROW_H + DB_INDEX_BOTTOM_PAD
    )
  })

  it('tạo compound schema groups với node cha đứng trước node con và toạ độ con tương đối', async () => {
    const orders = table('public', 'orders', [col('db:public.orders', 'id', 0, { is_pk: true })])
    const invoices = table('billing', 'invoices', [
      col('db:billing.invoices', 'id', 0, { is_pk: true }),
      col('db:billing.invoices', 'order_id', 1, { is_fk: true })
    ])
    const rel: DbRelation = {
      id: 'fk:invoices_order',
      source_table_id: invoices.id,
      source_column_id: 'db:billing.invoices.order_id',
      source_column_name: 'order_id',
      target_table_id: orders.id,
      target_column_id: 'db:public.orders.id',
      target_column_name: 'id',
      constraint_name: 'fk_invoices_order',
      on_delete: 'RESTRICT',
      on_update: 'NO ACTION',
      file: 'db/billing.sql',
      line: 12
    }

    const layout = await layoutDbSchema([orders, invoices], [rel], new Set(), runner)
    expect(layout.groups.map((g) => g.id).sort()).toEqual(['group:billing', 'group:public'])
    expect(layout.tables[orders.id].parentId).toBe('group:public')
    expect(layout.tables[invoices.id].parentId).toBe('group:billing')

    const { nodes, edges } = buildDbFlowElements({
      tables: [orders, invoices],
      layout,
      expandedTables: new Set(),
      selectedTableId: null,
      selectedRelationId: null,
      activeSchemaFilter: null,
      diagnosticsByTable: new Map(),
      onToggleExpand: () => {},
      onSelectSchema: () => {}
    })

    const firstTableIndex = nodes.findIndex((n) => n.type === 'dbTable')
    const lastGroupIndex = nodes.map((n) => n.type).lastIndexOf('dbGroup')
    expect(lastGroupIndex).toBeGreaterThanOrEqual(0)
    expect(lastGroupIndex).toBeLessThan(firstTableIndex)
    expect(nodes[0].zIndex).toBe(0)
    expect(nodes[firstTableIndex].zIndex).toBe(10)
    expect(edges).toHaveLength(1)
  })

  it('tách lệch ±8px khi hai FK cùng neo vào một cột trên cùng một cạnh bảng', () => {
    const orders = table('public', 'orders', [col('db:public.orders', 'id', 0, { is_pk: true })])
    const items = table('public', 'order_items', [
      col('db:public.order_items', 'id', 0, { is_pk: true }),
      col('db:public.order_items', 'order_id', 1, { is_fk: true })
    ])
    const invoices = table('public', 'invoices', [
      col('db:public.invoices', 'id', 0, { is_pk: true }),
      col('db:public.invoices', 'order_id', 1, { is_fk: true })
    ])
    const ordersBox = measureTableBox(orders, false)
    const itemsBox = measureTableBox(items, false)
    const invoicesBox = measureTableBox(invoices, false)

    const placed = {
      [orders.id]: { id: orders.id, x: 400, y: 80, absX: 400, absY: 80, box: ordersBox },
      [items.id]: { id: items.id, x: 0, y: 40, absX: 0, absY: 40, box: itemsBox },
      [invoices.id]: { id: invoices.id, x: 0, y: 260, absX: 0, absY: 260, box: invoicesBox }
    }
    const rels: DbRelation[] = [
      {
        id: 'fk:1',
        source_table_id: items.id,
        source_column_id: 'db:public.order_items.order_id',
        source_column_name: 'order_id',
        target_table_id: orders.id,
        target_column_id: 'db:public.orders.id',
        target_column_name: 'id',
        constraint_name: null,
        on_delete: 'CASCADE',
        on_update: 'NO ACTION',
        file: null,
        line: null
      },
      {
        id: 'fk:2',
        source_table_id: invoices.id,
        source_column_id: 'db:public.invoices.order_id',
        source_column_name: 'order_id',
        target_table_id: orders.id,
        target_column_id: 'db:public.orders.id',
        target_column_name: 'id',
        constraint_name: null,
        on_delete: 'RESTRICT',
        on_update: 'NO ACTION',
        file: null,
        line: null
      }
    ]

    const anchors = computeDbEdgeAnchors(rels, placed)
    expect(anchors.map((a) => a.targetOffsetY)).toEqual([-8, 8])
    expect(anchors.every((a) => a.targetHandle === 'tgt:db:public.orders.id:left')).toBe(true)
  })
})
