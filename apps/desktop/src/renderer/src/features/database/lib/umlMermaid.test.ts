import { describe, expect, it } from 'vitest'
import type { DbConceptualEntity, DbConceptualRelationship, DbTable } from '@nexgraph/contracts/db-types'
import { mermaidType, umlToMermaid } from './umlMermaid'

function entity(fullName: string, key: string[], attributes: string[], over: Partial<DbConceptualEntity> = {}): DbConceptualEntity {
  const [schema, label] = fullName.split('.')
  return { id: `db:${fullName}`, label: label ?? fullName, schema: schema ?? '', full_name: fullName, kind: 'table', key, attributes, ...over }
}

function table(fullName: string, types: Record<string, string>): DbTable {
  const [schema, name] = fullName.split('.')
  return {
    id: `db:${fullName}`,
    node_id: null,
    schema,
    name,
    full_name: fullName,
    kind: 'table',
    source: 'sql',
    file: null,
    line_start: null,
    line_end: null,
    description: null,
    columns: Object.entries(types).map(([colName, data_type], order) => ({
      id: `db:${fullName}.${colName}`,
      name: colName,
      data_type,
      is_pk: false,
      is_fk: false,
      is_unique: false,
      is_nullable: true,
      default_value: null,
      order
    })),
    indexes: [],
    has_cascade_in: false
  }
}

function rel(from: string, to: string, over: Partial<DbConceptualRelationship> = {}): DbConceptualRelationship {
  return {
    id: `rel:${from}>${to}`,
    from: `db:${from}`,
    to: `db:${to}`,
    from_card: '0..*',
    to_card: '1..1',
    kind: 'one_to_many',
    via: 'userID',
    junction: null,
    on_delete: null,
    self_reference: false,
    inferred: false,
    ...over
  }
}

const tablesOf = (...tables: DbTable[]) => new Map(tables.map((t) => [t.id, t]))

describe('mermaidType', () => {
  it('rút gọn kiểu về định danh Mermaid chấp nhận được', () => {
    expect(mermaidType('NUMERIC(10,2)')).toBe('NUMERIC_10_2')
    expect(mermaidType('TEXT[]')).toBe('TEXT_array')
    expect(mermaidType('character varying')).toBe('character_varying')
    expect(mermaidType('timestamp with time zone')).toBe('timestamp_with_time_zone')
    expect(mermaidType('  uuid ')).toBe('uuid')
  })

  it('kiểu chưa biết hoặc rỗng thì không in gì để khỏi gây hiểu nhầm', () => {
    expect(mermaidType('')).toBe('')
    expect(mermaidType('unknown')).toBe('')
    expect(mermaidType('UNKNOWN')).toBe('')
    expect(mermaidType('()')).toBe('')
  })
})

describe('umlToMermaid', () => {
  const user = entity('public.User', ['id'], ['email'])
  const order = entity('public.Order', ['id'], ['status', 'total'])
  const tag = entity('public.Tag', ['id'], [])
  const tables = tablesOf(
    table('public.User', { id: 'uuid', email: 'varchar(255)' }),
    table('public.Order', { id: 'uuid', status: 'text', total: 'NUMERIC(10,2)' }),
    table('public.Tag', { id: 'int' })
  )

  it('mỗi bảng là một lớp «table» với khoá chính ghi PK rồi các cột kèm kiểu', () => {
    const text = umlToMermaid([user, order], [], tables)
    expect(text.split('\n')).toEqual([
      'classDiagram',
      '  class User {',
      '    <<table>>',
      '    +uuid id PK',
      '    +varchar_255 email',
      '  }',
      '  class Order {',
      '    <<table>>',
      '    +uuid id PK',
      '    +text status',
      '    +NUMERIC_10_2 total',
      '  }'
    ])
  })

  it('bản số đặt cạnh đúng lớp: cha ghi to_card, con ghi from_card, theo ký pháp UML', () => {
    const text = umlToMermaid([user, order], [rel('public.Order', 'public.User')], tables)
    expect(text).toContain('  User "1" -- "*" Order : userID')
    const optional = umlToMermaid([user, order], [rel('public.Order', 'public.User', { to_card: '0..1' })], tables)
    expect(optional).toContain('  User "0..1" -- "*" Order : userID')
    const oneToOne = umlToMermaid([user, order], [rel('public.Order', 'public.User', { from_card: '1..1', kind: 'one_to_one' })], tables)
    expect(oneToOne).toContain('  User "1" -- "1" Order : userID')
  })

  it('quan hệ N-N suy ra thì nối đứt hai đầu bội số *, nhãn là bảng trung gian', () => {
    const m2m = rel('public.Order', 'public.Tag', {
      kind: 'many_to_many',
      from_card: '0..*',
      to_card: '0..*',
      via: 'OrderTag',
      junction: 'db:public.OrderTag',
      inferred: true
    })
    const text = umlToMermaid([order, tag], [m2m], tables)
    expect(text).toContain('  Order "*" .. "*" Tag : OrderTag')
    expect(text).not.toContain('--')
  })

  it('in đủ cột, không cắt ở 8 dòng như canvas', () => {
    const wide = entity('public.Wide', ['id'], Array.from({ length: 12 }, (_, i) => `c${i}`))
    const text = umlToMermaid([wide], [], tablesOf(table('public.Wide', { id: 'int' })))
    expect(text.split('\n').filter((l) => l.startsWith('    +'))).toHaveLength(13)
  })

  it('cột không biết kiểu chỉ in tên, không in "unknown"', () => {
    const e = entity('public.T', [], ['a', 'b'])
    const text = umlToMermaid([e], [], tablesOf(table('public.T', { a: 'unknown', b: 'int' })))
    expect(text).toContain('    +a\n')
    expect(text).toContain('    +int b')
    expect(text).not.toMatch(/unknown/i)
  })

  it('bảng không có trong tra cứu kiểu (đã lọc mất) vẫn xuất được, chỉ thiếu kiểu', () => {
    const text = umlToMermaid([user], [], new Map())
    expect(text).toContain('    +id PK')
    expect(text).toContain('    +email')
  })

  it('tên có ký tự lạ được làm sạch và giữ tên gốc làm nhãn; view mang tiền kiểu «view»', () => {
    const odd = entity('public.order items', ['id'], ['unit price'], { label: 'order items', kind: 'view' })
    const text = umlToMermaid([odd], [], new Map())
    expect(text).toContain('  class order_items["order items"] {')
    expect(text).toContain('    <<view>>')
    expect(text).toContain('    +unit_price')
  })

  it('nhãn có dấu nháy kép không làm vỡ cú pháp', () => {
    const quoted = entity('public.say"hi"', [], [], { label: 'say"hi"' })
    expect(umlToMermaid([quoted], [], new Map())).toContain('class say_hi["say\'hi\'"] {')
  })

  it('tên bắt đầu bằng số được thêm gạch dưới để thành định danh hợp lệ', () => {
    const e = entity('public.2fa', [], [], { label: '2fa' })
    expect(umlToMermaid([e], [], new Map())).toContain('class _2fa["2fa"] {')
  })

  it('hai bảng cùng tên khác schema được tách bằng tên đầy đủ, vẫn nối đúng đầu', () => {
    const a = entity('auth.users', ['id'], [])
    const b = entity('public.users', ['id'], [])
    const text = umlToMermaid([a, b], [rel('public.users', 'auth.users', { via: 'auth_id' })], new Map())
    expect(text).toContain('class users {')
    expect(text).toContain('class public_users["users"] {')
    expect(text).toContain('  users "1" -- "*" public_users : auth_id')
  })

  it('đường nối tới thực thể không có trong sơ đồ (bị lọc) thì bỏ qua', () => {
    const text = umlToMermaid([order], [rel('public.Order', 'public.User')], tables)
    expect(text).not.toContain('--')
  })

  it('nhãn đường nối không chứa dấu hai chấm hay xuống dòng', () => {
    const text = umlToMermaid([user, order], [rel('public.Order', 'public.User', { via: 'a:b\nc, d' })], tables)
    expect(text).toContain(' : a b c, d')
  })

  it('không có đường nối nhãn thì không in dấu hai chấm thừa', () => {
    const text = umlToMermaid([user, order], [rel('public.Order', 'public.User', { via: '' })], tables)
    expect(text).toContain('  User "1" -- "*" Order\n'.trimEnd())
    expect(text).not.toMatch(/Order :\s*$/m)
  })
})
