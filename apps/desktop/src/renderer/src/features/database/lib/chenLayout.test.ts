import { describe, expect, it } from 'vitest'
import type { DbConceptualEntity, DbConceptualRelationship } from '@nexgraph/contracts/db-types'
import { buildChenFlow, chenCardinality, diamondId } from './chenLayout'
import { defaultRelationLabel, relationLabelKey } from './relationLabels'

function entity(name: string): DbConceptualEntity {
  return { id: `db:${name}`, label: name, schema: 'public', full_name: name, kind: 'table', key: ['id'], attributes: [] }
}

function rel(kind: DbConceptualRelationship['kind'], via = 'user_id'): DbConceptualRelationship {
  return {
    id: `rel:${kind}`,
    from: 'db:orders',
    to: 'db:users',
    from_card: '0..*',
    to_card: '1..1',
    kind,
    via,
    junction: null,
    on_delete: null,
    self_reference: false,
    inferred: kind === 'many_to_many'
  }
}

describe('chenCardinality', () => {
  it('bảng con là N, bảng cha là 1; 1-1 và N-N viết đúng ký hiệu', () => {
    expect(chenCardinality(rel('one_to_many'))).toEqual({ from: 'N', to: '1' })
    expect(chenCardinality(rel('one_to_one'))).toEqual({ from: '1', to: '1' })
    expect(chenCardinality(rel('many_to_many'))).toEqual({ from: 'M', to: 'N' })
  })
})

describe('buildChenFlow', () => {
  const relationship = rel('one_to_many')
  const id = diamondId(relationship)
  const box = (x: number) => ({ x, y: 0, width: 200, height: 46 })

  it('mỗi quan hệ thành một hình thoi và hai nhánh mang bản số', () => {
    const { nodes, edges } = buildChenFlow({
      entities: [entity('orders'), entity('users')],
      relationships: [relationship],
      boxes: { 'db:orders': box(0), [id]: box(300), 'db:users': box(600) },
      selectedId: null,
      labelOf: () => 'đặt bởi'
    })
    expect(nodes.map((n) => n.type).sort()).toEqual(['chenEntity', 'chenEntity', 'chenRelation'])
    expect(nodes.find((n) => n.id === id)?.data.label).toBe('đặt bởi')
    expect(edges.map((e) => [e.source, e.target, e.label])).toEqual([
      ['db:orders', id, 'N'],
      [id, 'db:users', '1']
    ])
  })

  it('quan hệ chưa có vị trí cho hình thoi thì chưa vẽ', () => {
    const { edges } = buildChenFlow({
      entities: [entity('orders'), entity('users')],
      relationships: [relationship],
      boxes: { 'db:orders': box(0), 'db:users': box(600) },
      selectedId: null,
      labelOf: () => ''
    })
    expect(edges).toEqual([])
  })
})

describe('nhãn quan hệ', () => {
  it('mặc định là động từ cho 1-N và nói rõ bảng trung gian cho N-N', () => {
    expect(defaultRelationLabel(rel('one_to_many'))).toBe('có')
    expect(defaultRelationLabel(rel('many_to_many', 'OrderTag'))).toBe('qua OrderTag (suy ra)')
  })

  it('khoá chú thích gồm hai bảng và cột khoá ngoại', () => {
    expect(relationLabelKey(rel('one_to_many'))).toBe('db:orders|user_id|db:users')
  })
})
