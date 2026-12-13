import { describe, expect, it } from 'vitest'
import type { DbRelation, DbTable } from '@nexgraph/contracts/db-types'
import { statsToMarkdown } from './statsMarkdown'
import { buildDbStats, STATS_TOP_N } from './statsView'

function table(fullName: string, columns: string[], pk = 'id'): DbTable {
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
    columns: columns.map((c, order) => ({
      id: `db:${fullName}.${c}`,
      name: c,
      data_type: 'text',
      is_pk: c === pk,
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

function fk(source: string, target: string): DbRelation {
  return {
    id: `fk:${source}->${target}`,
    source_table_id: `db:${source}`,
    source_column_id: `db:${source}.x`,
    source_column_name: 'x',
    target_table_id: `db:${target}`,
    target_column_id: `db:${target}.id`,
    target_column_name: 'id',
    constraint_name: null,
    on_delete: 'RESTRICT',
    on_update: 'NO ACTION',
    file: null,
    line: null
  }
}

describe('statsToMarkdown', () => {
  const tables = [
    table('public.User', ['id', 'email', 'name']),
    table('public.Order', ['id', 'userID']),
    table('public.Audit', ['message'], 'none')
  ]
  const text = statsToMarkdown(buildDbStats(tables, [fk('public.Order', 'public.User')]))

  it('mở đầu bằng bảng chỉ số với số liệu đúng', () => {
    const head = text.split('\n').slice(0, 5)
    expect(head).toEqual(['## Thống kê lược đồ', '', '| Chỉ số | Giá trị |', '| --- | ---: |', '| Bảng | 3 |'])
    expect(text).toContain('| Cột | 6 |')
    expect(text).toContain('| Khoá ngoại | 1 |')
    expect(text).toContain('| Bảng không có khoá chính | 1 |')
    expect(text).toContain('| Bảng đứng riêng | 1 |')
  })

  it('xếp hạng là bảng hai cột giảm dần, danh sách là gạch đầu dòng', () => {
    expect(text).toContain('### Bảng nhiều cột nhất')
    expect(text).toMatch(/\| User \| 3 \|\n\| Order \| 2 \|\n\| Audit \| 1 \|/)
    expect(text).toContain('### Được tham chiếu nhiều nhất')
    expect(text).toMatch(/Được tham chiếu nhiều nhất[\s\S]*\| User \| 1 \|/)
    expect(text).toMatch(/### Bảng đứng riêng[\s\S]*\n- Audit\n/)
    expect(text).toMatch(/### Bảng không có khoá chính[\s\S]*\n- Audit\n/)
  })

  it('mỗi thẻ có ghi chú nghiệp vụ in nghiêng ngay dưới đề mục', () => {
    expect(text).toContain('### Bảng nhiều cột nhất\n\n_Số cột của mỗi bảng. Bảng quá rộng thường gánh nhiều việc cùng lúc._\n')
  })

  it('thẻ không có dòng nào in câu "trống" thay vì bỏ mất đề mục', () => {
    const none = statsToMarkdown(buildDbStats([table('public.A', ['id']), table('public.B', ['id'])], []))
    expect(none).toContain('### Được tham chiếu nhiều nhất')
    expect(none).toContain('Chưa có khoá ngoại nào nối các bảng trong phạm vi này.')
    expect(none).toContain('Mọi bảng đều có khoá chính.')
  })

  it('danh sách dài bị cắt ở top 10 thì ghi "Hiện 10/N bảng."', () => {
    const many = Array.from({ length: STATS_TOP_N + 3 }, (_, i) => table(`public.T${String(i).padStart(2, '0')}`, ['id', 'a']))
    const long = statsToMarkdown(buildDbStats(many, []))
    expect(long).toContain(`Hiện ${STATS_TOP_N}/${STATS_TOP_N + 3} bảng.`)
    expect(long.split('\n').filter((l) => /^\| T\d\d \| 2 \|$/.test(l))).toHaveLength(STATS_TOP_N)
  })

  it('đủ ít thì không có dòng "Hiện …"', () => {
    expect(text).not.toContain('Hiện ')
  })

  it('dấu | trong tên bảng được escape để không vỡ cột Markdown', () => {
    const odd = statsToMarkdown(buildDbStats([table('public.a|b', ['id', 'x'])], []))
    expect(odd).toContain('| a\\|b | 2 |')
  })

  it('kết thúc bằng đúng một dấu xuống dòng', () => {
    expect(text.endsWith('\n')).toBe(true)
    expect(text.endsWith('\n\n')).toBe(false)
  })
})
