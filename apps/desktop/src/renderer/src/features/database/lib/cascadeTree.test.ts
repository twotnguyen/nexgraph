import { describe, expect, it } from 'vitest'
import type { DbCascadeImpactItem, DbDeleteImpactItem, DbTableUsage } from '@nexgraph/contracts/db-types'
import {
  buildCascadeTree,
  cascadeTreeToText,
  cascadeVerdictText,
  countCascadeNodes,
  displayTableName,
  type CascadeNode
} from './cascadeTree'

type Impact = DbTableUsage['delete_impact']

function item(full: string, column: string, parent?: string, onDelete?: DbDeleteImpactItem['on_delete']): DbDeleteImpactItem {
  return { table_id: `db:${full}`, full_name: full, via_column: column, ...(parent ? { parent_id: `db:${parent}` } : {}), ...(onDelete ? { on_delete: onDelete } : {}) }
}

function cascade(full: string, column: string, depth: number, parent?: string): DbCascadeImpactItem {
  return { ...item(full, column, parent, 'CASCADE'), depth }
}

function impact(over: Partial<Impact>): Impact {
  return { cascades_to: [], blocked_by: [], nullifies: [], ...over }
}

/** Dạng gọn của cây để so sánh: `action:tên(cột)` kèm cây con. */
function shape(nodes: readonly CascadeNode[]): unknown[] {
  return nodes.map((n) => {
    const head = `${n.action}:${n.label}(${n.columns.join(',')})${n.repeated ? '*' : ''}`
    return n.children.length > 0 ? { [head]: shape(n.children) } : head
  })
}

describe('cây xoá dây chuyền', () => {
  it('Product (phác thảo kế hoạch 4.4): hai RESTRICT chặn xoá đứng trước, SET NULL đứng cuối', () => {
    const tree = buildCascadeTree(
      'db:public.Product',
      impact({
        blocked_by: [
          item('public.ProductCategory', 'productID', 'public.Product', 'RESTRICT'),
          item('public.ProductVariant', 'productID', 'public.Product', 'RESTRICT')
        ],
        nullifies: [item('public.ProductImage', 'productID', 'public.Product', 'SET NULL')]
      })
    )
    expect(shape(tree.nodes)).toEqual(['blocked:ProductCategory(productID)', 'blocked:ProductVariant(productID)', 'nullify:ProductImage(productID)'])
    expect(tree.counts).toEqual({ cascade: 0, blocked: 2, nullify: 1 })
    expect(tree.verdict).toEqual({ kind: 'blocked', tables: ['ProductCategory', 'ProductVariant'] })
  })

  it('Cart: một CASCADE tới CartItem, không bị chặn', () => {
    const tree = buildCascadeTree('db:public.Cart', impact({ cascades_to: [cascade('public.CartItem', 'cartID', 1, 'public.Cart')] }))
    expect(shape(tree.nodes)).toEqual(['cascade:CartItem(cartID)'])
    expect(tree.verdict).toEqual({ kind: 'cascades', tables: ['CartItem'] })
  })

  it('nhánh lồng nhau: bảng bị xoá theo mang các lá riêng của nó dưới đúng bảng cha', () => {
    // Giống fixture thương mại của engine: xoá customers -> orders (CASCADE) -> order_items (CASCADE);
    // billing.invoices chặn xoá qua orders và bị đặt NULL qua customers.
    const tree = buildCascadeTree(
      'db:public.customers',
      impact({
        cascades_to: [
          cascade('public.orders', 'customer_id', 1, 'public.customers'),
          cascade('public.order_items', 'order_id', 2, 'public.orders')
        ],
        blocked_by: [item('billing.invoices', 'order_id', 'public.orders', 'RESTRICT')],
        nullifies: [item('billing.invoices', 'reviewer_id', 'public.customers', 'SET NULL')]
      })
    )
    expect(shape(tree.nodes)).toEqual([
      { 'cascade:orders(customer_id)': ['blocked:billing.invoices(order_id)', 'cascade:order_items(order_id)'] },
      'nullify:billing.invoices(reviewer_id)'
    ])
    // Không mất mục nào: số nút = tổng số mục của delete_impact.
    expect(countCascadeNodes(tree.nodes)).toBe(4)
    expect(tree.verdict.kind).toBe('blocked')
  })

  it('nhiều cột của cùng một khoá ngoại ghép thành một nút', () => {
    const tree = buildCascadeTree(
      'db:public.Order',
      impact({ cascades_to: [cascade('public.Line', 'orderID', 1, 'public.Order'), cascade('public.Line', 'orderRev', 1, 'public.Order')] })
    )
    expect(shape(tree.nodes)).toEqual(['cascade:Line(orderID,orderRev)'])
  })

  it('cùng một bảng nhưng khác loại (CASCADE qua cột này, SET NULL qua cột kia) là hai nút', () => {
    const tree = buildCascadeTree(
      'db:public.User',
      impact({
        cascades_to: [cascade('public.Message', 'senderID', 1, 'public.User')],
        nullifies: [item('public.Message', 'receiverID', 'public.User', 'SET NULL')]
      })
    )
    expect(shape(tree.nodes)).toEqual(['cascade:Message(senderID)', 'nullify:Message(receiverID)'])
  })

  it('bảng tới được bằng hai đường CASCADE chỉ mở rộng một lần; lần sau là nút lặp, cây hữu hạn', () => {
    const tree = buildCascadeTree(
      'db:public.R',
      impact({
        cascades_to: [
          cascade('public.A', 'rID', 1, 'public.R'),
          cascade('public.B', 'rID', 1, 'public.R'),
          cascade('public.C', 'aID', 2, 'public.A'),
          cascade('public.C', 'bID', 2, 'public.B'),
          cascade('public.D', 'cID', 3, 'public.C')
        ]
      })
    )
    expect(shape(tree.nodes)).toEqual([{ 'cascade:A(rID)': [{ 'cascade:C(aID)': ['cascade:D(cID)'] }] }, { 'cascade:B(rID)': ['cascade:C(bID)*'] }])
    // Mỗi mục của delete_impact đúng một nút; nút lặp chính là mục thứ hai của C, không phải nút thừa.
    expect(countCascadeNodes(tree.nodes)).toBe(5)
  })

  it('vòng CASCADE giữa hai bảng dừng ở nút lặp', () => {
    const tree = buildCascadeTree(
      'db:public.R',
      impact({
        cascades_to: [
          cascade('public.A', 'rID', 1, 'public.R'),
          cascade('public.B', 'aID', 2, 'public.A'),
          cascade('public.A', 'bID', 3, 'public.B')
        ]
      })
    )
    expect(shape(tree.nodes)).toEqual([{ 'cascade:A(rID)': [{ 'cascade:B(aID)': ['cascade:A(bID)*'] }] }])
  })

  it('dữ liệu từ engine cũ không có parent_id: cây phẳng dưới gốc, không mất mục nào', () => {
    const tree = buildCascadeTree(
      'db:public.customers',
      impact({
        cascades_to: [{ ...item('public.orders', 'customer_id'), depth: 1 }, { ...item('public.order_items', 'order_id'), depth: 2 }],
        blocked_by: [item('billing.invoices', 'order_id')]
      })
    )
    expect(shape(tree.nodes)).toEqual(['blocked:billing.invoices(order_id)', 'cascade:order_items(order_id)', 'cascade:orders(customer_id)'])
    expect(tree.nodes.find((n) => n.action === 'blocked')?.onDelete).toBe('RESTRICT')
  })

  it('mục trỏ tới bảng cha không có trong cây vẫn hiện (dưới gốc) thay vì biến mất', () => {
    const tree = buildCascadeTree('db:public.R', impact({ nullifies: [item('public.X', 'yID', 'public.Ghost', 'SET NULL')] }))
    expect(shape(tree.nodes)).toEqual(['nullify:X(yID)'])
  })

  it('giữ hành vi ON DELETE gốc để phân biệt NO ACTION với RESTRICT và SET DEFAULT với SET NULL', () => {
    const tree = buildCascadeTree(
      'db:public.R',
      impact({ blocked_by: [item('public.A', 'rID', 'public.R', 'NO ACTION')], nullifies: [item('public.B', 'rID', 'public.R', 'SET DEFAULT')] })
    )
    expect(tree.nodes.map((n) => n.onDelete)).toEqual(['NO ACTION', 'SET DEFAULT'])
  })

  it('kết luận: chặn > kéo theo > đặt NULL > không ảnh hưởng', () => {
    expect(buildCascadeTree('db:public.R', impact({})).verdict).toEqual({ kind: 'free', tables: [] })
    expect(buildCascadeTree('db:public.R', impact({ nullifies: [item('public.X', 'rID', 'public.R')] })).verdict.kind).toBe('nullifies')
    expect(buildCascadeTree('db:public.R', impact({ nullifies: [item('public.X', 'rID', 'public.R')], cascades_to: [cascade('public.Y', 'rID', 1, 'public.R')] })).verdict.kind).toBe('cascades')
    expect(cascadeVerdictText({ kind: 'free', tables: [] })).toBe('Kết luận: xoá được; không ảnh hưởng bảng nào khác.')
    expect(cascadeVerdictText({ kind: 'blocked', tables: ['A', 'B'] })).toBe('Kết luận: không xoá được khi còn bản ghi ở A, B tham chiếu tới.')
  })

  it('bỏ tiền tố public. nhưng giữ schema khác', () => {
    expect(displayTableName('public.Order')).toBe('Order')
    expect(displayTableName('billing.invoices')).toBe('billing.invoices')
  })

  it('bản sao chép dạng chữ đúng theo phác thảo của kế hoạch', () => {
    const product = buildCascadeTree(
      'db:public.Product',
      impact({
        blocked_by: [
          item('public.ProductCategory', 'productID', 'public.Product', 'RESTRICT'),
          item('public.ProductVariant', 'productID', 'public.Product', 'RESTRICT')
        ],
        nullifies: [item('public.ProductImage', 'productID', 'public.Product', 'SET NULL')]
      })
    )
    expect(cascadeTreeToText('Product', product)).toBe(
      [
        'Xoá 1 bản ghi Product',
        '├─ RESTRICT ✕ ProductCategory.productID (chặn xoá)',
        '├─ RESTRICT ✕ ProductVariant.productID (chặn xoá)',
        '└─ SET NULL → ProductImage.productID',
        'Kết luận: không xoá được khi còn bản ghi ở ProductCategory, ProductVariant tham chiếu tới.'
      ].join('\n')
    )

    const nested = buildCascadeTree(
      'db:public.customers',
      impact({
        cascades_to: [cascade('public.orders', 'customer_id', 1, 'public.customers'), cascade('public.order_items', 'order_id', 2, 'public.orders')]
      })
    )
    expect(cascadeTreeToText('customers', nested)).toBe(
      ['Xoá 1 bản ghi customers', '└─ CASCADE → orders.customer_id', '   └─ CASCADE → order_items.order_id', 'Kết luận: xoá được; kéo theo xoá bản ghi ở orders, order_items.'].join('\n')
    )
  })
})
