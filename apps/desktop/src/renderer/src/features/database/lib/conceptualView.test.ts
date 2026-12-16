import { describe, expect, it } from 'vitest'
import type { DbConceptualEntity, DbConceptualModel, DbConceptualRelationship } from '@nexgraph/contracts/db-types'
import { CONCEPTUAL_ENTITY_CAP, filterConceptualModel, isAuditAttribute, withoutAuditAttributes } from './conceptualView'

function entity(name: string, over: Partial<DbConceptualEntity> = {}): DbConceptualEntity {
  return {
    id: `db:public.${name}`,
    label: name,
    schema: 'public',
    full_name: `public.${name}`,
    kind: 'table',
    key: ['id'],
    attributes: ['title'],
    ...over
  }
}

function rel(from: string, to: string): DbConceptualRelationship {
  return {
    id: `rel:${from}>${to}`,
    from: `db:public.${from}`,
    to: `db:public.${to}`,
    from_card: '0..*',
    to_card: '1..1',
    kind: 'one_to_many',
    via: `${to}ID`,
    junction: null,
    on_delete: 'NO ACTION',
    self_reference: from === to,
    inferred: false
  }
}

function model(entities: DbConceptualEntity[], relationships: DbConceptualRelationship[]): DbConceptualModel {
  return {
    status: 'ready',
    entities,
    relationships,
    junctions: [],
    stats: { entities: entities.length, relationships: relationships.length, junctions: 0, inferred: 0 }
  }
}

const none = { schemaFilter: null, query: '', selectedId: null }

describe('lọc ERD khái niệm', () => {
  const m = model(
    [entity('User'), entity('Order'), entity('Invoice', { schema: 'billing', full_name: 'billing.Invoice', id: 'db:billing.Invoice' })],
    [rel('Order', 'User')]
  )

  it('không lọc thì giữ nguyên và không ẩn gì', () => {
    const view = filterConceptualModel(m, none)
    expect(view.entities).toHaveLength(3)
    expect(view.relationships).toHaveLength(1)
    expect(view.hidden).toBe(0)
  })

  it('lọc theo schema và bỏ quan hệ có một đầu bị lọc mất', () => {
    const view = filterConceptualModel(m, { ...none, schemaFilter: 'billing' })
    expect(view.entities.map((e) => e.label)).toEqual(['Invoice'])
    expect(view.relationships).toEqual([])
  })

  it('tìm theo tên bảng hoặc thuộc tính, không phân biệt hoa thường', () => {
    expect(filterConceptualModel(m, { ...none, query: 'ORD' }).entities.map((e) => e.label)).toEqual(['Order'])
    expect(filterConceptualModel(m, { ...none, query: 'title' }).entities).toHaveLength(3)
    expect(filterConceptualModel(m, { ...none, query: 'khong-co' }).entities).toEqual([])
  })
})

describe('giới hạn số thực thể', () => {
  // Một ngôi sao trung tâm "Hub" nối với 5 nhánh, thêm 4 thực thể rời.
  const names = ['Hub', 'A', 'B', 'C', 'D', 'E', 'X1', 'X2', 'X3', 'X4']
  const m = model(
    names.map((n) => entity(n)),
    ['A', 'B', 'C', 'D', 'E'].map((n) => rel(n, 'Hub'))
  )

  it('mặc định là 150', () => {
    expect(CONCEPTUAL_ENTITY_CAP).toBe(150)
  })

  it('vượt giới hạn mà chưa chọn gì thì giữ bảng nhiều quan hệ nhất và báo số bị ẩn', () => {
    const view = filterConceptualModel(m, { ...none, cap: 3 })
    expect(view.entities).toHaveLength(3)
    expect(view.entities.map((e) => e.label)).toContain('Hub')
    expect(view.total).toBe(10)
    expect(view.hidden).toBe(7)
    // Quan hệ chỉ giữ khi cả hai đầu còn hiện.
    const ids = new Set(view.entities.map((e) => e.id))
    expect(view.relationships.every((r) => ids.has(r.from) && ids.has(r.to))).toBe(true)
  })

  it('có thực thể đang chọn thì lấy vùng lân cận của nó trước', () => {
    const view = filterConceptualModel(m, { ...none, cap: 3, selectedId: 'db:public.X1' })
    // X1 không có láng giềng nên phần còn lại bù theo bậc: Hub trước.
    expect(view.entities.map((e) => e.label)).toContain('X1')
    expect(view.entities.map((e) => e.label)).toContain('Hub')

    const around = filterConceptualModel(m, { ...none, cap: 3, selectedId: 'db:public.A' })
    expect(around.entities).toHaveLength(3)
    expect(around.entities.map((e) => e.label)).toEqual(expect.arrayContaining(['A', 'Hub']))
  })

  it('giữ nguyên thứ tự gốc của thực thể', () => {
    const view = filterConceptualModel(m, { ...none, cap: 4 })
    const order = view.entities.map((e) => names.indexOf(e.label))
    expect([...order].sort((a, b) => a - b)).toEqual(order)
  })
})

describe('withoutAuditAttributes', () => {
  it('bỏ cột ghi vết ở cả hai kiểu đặt tên, giữ cột nghiệp vụ trông na ná', () => {
    const [entity] = withoutAuditAttributes([
      {
        id: 'db:public.orders',
        label: 'orders',
        schema: 'public',
        full_name: 'public.orders',
        kind: 'table',
        key: ['id'],
        attributes: ['total', 'createdAt', 'created_at', 'updatedBy', 'updated_by_id', 'deleted_at', 'isDeleted', 'createdBy', 'due_at', 'creator_note']
      }
    ])
    expect(entity.attributes).toEqual(['total', 'due_at', 'creator_note'])
    expect(entity.key).toEqual(['id'])
  })

  it('nhận diện từng tên', () => {
    for (const name of ['createdAt', 'UPDATED_AT', 'deleted_by', 'modified_on', 'is_deleted']) expect(isAuditAttribute(name)).toBe(true)
    for (const name of ['created', 'published_at', 'deleted_reason', 'status']) expect(isAuditAttribute(name)).toBe(false)
  })
})
