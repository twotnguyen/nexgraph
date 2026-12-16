import { describe, expect, it } from 'vitest'
import type { DbDiagnostic } from '@nexgraph/contracts/db-types'
import { combinedFixes, groupDiagnostics } from './diagnosticGroups'

function diag(
  id: string,
  rule: DbDiagnostic['rule'],
  severity: DbDiagnostic['severity'],
  over: Partial<DbDiagnostic> = {}
): DbDiagnostic {
  return { id, rule, severity, table_id: 'db:public.orders', title: id, detail: '', ...over } as DbDiagnostic
}

describe('groupDiagnostics', () => {
  it('gom theo luật; nhóm nặng nhất đứng trước, cùng mức thì nhóm nhiều mục hơn đứng trước', () => {
    const groups = groupDiagnostics([
      diag('a', 'unused_table', 'info'),
      diag('b', 'missing_fk_index', 'warning'),
      diag('c', 'missing_primary_key', 'warning'),
      diag('d', 'missing_primary_key', 'warning'),
      diag('e', 'fk_cycle', 'error')
    ])
    expect(groups.map((g) => [g.rule, g.severity, g.items.map((d) => d.id)])).toEqual([
      ['fk_cycle', 'error', ['e']],
      ['missing_primary_key', 'warning', ['c', 'd']],
      ['missing_fk_index', 'warning', ['b']],
      ['unused_table', 'info', ['a']]
    ])
  })

  it('mức của nhóm là mức nặng nhất trong nhóm', () => {
    const [group] = groupDiagnostics([diag('a', 'schema_conflict', 'info'), diag('b', 'schema_conflict', 'error')])
    expect(group.severity).toBe('error')
  })
})

describe('combinedFixes', () => {
  const name = (id: string) => id.replace('db:public.', '')

  it('nối các cách sửa, mỗi đoạn kèm tên bảng theo cú pháp chú thích của loại mã', () => {
    const text = combinedFixes(
      [
        diag('a', 'missing_fk_index', 'warning', { fix: { kind: 'sql', snippet: 'CREATE INDEX a ON orders (user_id);' } }),
        diag('b', 'missing_fk_index', 'warning', { table_id: 'db:public.items', fix: { kind: 'prisma', snippet: '@@index([orderId])' } }),
        diag('c', 'missing_fk_index', 'warning')
      ],
      name
    )
    expect(text).toBe('-- orders\nCREATE INDEX a ON orders (user_id);\n\n// items\n@@index([orderId])')
  })

  it('đoạn trùng chỉ chép một lần; không mục nào có cách sửa thì rỗng', () => {
    const fix = { kind: 'sql', snippet: 'CREATE INDEX a ON orders (user_id);' } as const
    expect(combinedFixes([diag('a', 'missing_fk_index', 'warning', { fix }), diag('b', 'missing_fk_index', 'warning', { fix })], name)).toBe(
      '-- orders\nCREATE INDEX a ON orders (user_id);'
    )
    expect(combinedFixes([diag('c', 'unused_table', 'info')], name)).toBe('')
  })
})
