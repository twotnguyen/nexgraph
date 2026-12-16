import { describe, expect, it } from 'vitest'
import { conceptualType, umlColumnType } from './umlTypes'

describe('conceptualType', () => {
  it.each([
    ['uuid', 'string'],
    ['VARCHAR(255)', 'string'],
    ['character varying(40)', 'string'],
    ['text[]', 'string[]'],
    ['bigint', 'int'],
    ['serial', 'int'],
    ['Int', 'int'],
    ['numeric(10,2)', 'decimal'],
    ['double precision', 'decimal'],
    ['boolean', 'bool'],
    ['tinyint(1)', 'bool'],
    ['timestamp with time zone', 'datetime'],
    ['DateTime', 'datetime'],
    ['jsonb', 'json'],
    ['bytea', 'bytes'],
    ['geometry(Point)', 'geometry(Point)'],
    ['interval', 'interval'],
    ['unknown', ''],
    ['', '']
  ])('%s -> %s', (raw, expected) => {
    expect(conceptualType(raw)).toBe(expected)
  })
})

describe('umlColumnType', () => {
  it('cột enum hiện tên enum ở chế độ khái niệm và kiểu thô ở chế độ SQL', () => {
    const column = { data_type: 'text', enum: 'OrderStatus' }
    expect(umlColumnType(column, 'conceptual')).toBe('OrderStatus')
    expect(umlColumnType(column, 'sql')).toBe('text')
  })

  it('không có cột thì không có kiểu', () => {
    expect(umlColumnType(undefined, 'conceptual')).toBe('')
  })
})
