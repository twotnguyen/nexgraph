import { describe, expect, it } from 'vitest'
import type { DbSchemaGraph } from '@nexgraph/contracts/db-types'
import {
  DB_DATA_CACHE_LIMIT,
  patchDbSession,
  readDbData,
  readDbSession,
  readDbViewport,
  reconcileSelection,
  saveDbViewport,
  writeDbData
} from './dbSession'

const schema = {
  status: 'ready',
  schemas: ['public'],
  tables: [{ id: 'db:public.User' }],
  relations: [{ id: 'fk:1' }],
  stats: {}
} as unknown as DbSchemaGraph

describe('dbSession', () => {
  it('lưu lựa chọn riêng theo từng dự án', () => {
    patchDbSession('a', { query: 'user', selectedTableId: 'db:public.User' })
    expect(readDbSession('a')).toMatchObject({ query: 'user', selectedTableId: 'db:public.User' })
    expect(readDbSession('b')).toMatchObject({ query: '', selectedTableId: null })
  })

  it('bản đệm dữ liệu chỉ dùng được với đúng phiên bản đồ thị', () => {
    writeDbData('a', { revision: 3, schema, diagnostics: [] })
    expect(readDbData('a', 3)?.schema).toBe(schema)
    expect(readDbData('a', 4)).toBeNull()
  })

  it('vượt giới hạn thì bỏ dữ liệu của dự án lâu không dùng nhất nhưng giữ lựa chọn của nó', () => {
    patchDbSession('p0', { query: 'giữ' })
    for (let i = 0; i <= DB_DATA_CACHE_LIMIT; i += 1) writeDbData(`p${i}`, { revision: 1, schema, diagnostics: [] })
    expect(readDbData('p0', 1)).toBeNull()
    expect(readDbData(`p${DB_DATA_CACHE_LIMIT}`, 1)).not.toBeNull()
    expect(readDbSession('p0').query).toBe('giữ')
  })

  it('khung nhìn nhớ theo chế độ và chỉ áp dụng khi bộ lọc, dữ liệu không đổi', () => {
    saveDbViewport('a', 'physical', { x: 10, y: 20, zoom: 0.8, key: 'k1' })
    expect(readDbViewport('a', 'physical', 'k1')).toMatchObject({ x: 10, y: 20, zoom: 0.8 })
    expect(readDbViewport('a', 'physical', 'k2')).toBeNull()
    expect(readDbViewport('a', 'uml', 'k1')).toBeNull()
  })
})

describe('reconcileSelection', () => {
  const state = { selectedTableId: 'db:public.User', selectedRelationId: 'fk:1', inspectorOpen: true, schemaFilter: 'public' }

  it('giữ nguyên khi bảng, quan hệ và schema còn tồn tại', () => {
    expect(reconcileSelection(state, schema)).toEqual(state)
  })

  it('bảng biến mất thì bỏ chọn và đóng bảng thông tin', () => {
    expect(reconcileSelection(state, { ...schema, tables: [] })).toMatchObject({ selectedTableId: null, selectedRelationId: null, inspectorOpen: false })
  })

  it('quan hệ biến mất thì chỉ bỏ quan hệ', () => {
    expect(reconcileSelection(state, { ...schema, relations: [] })).toEqual({ ...state, selectedRelationId: null })
  })

  it('schema đang lọc biến mất thì bỏ lọc; bảng chẩn đoán đang mở không chọn bảng nào vẫn mở', () => {
    expect(reconcileSelection({ ...state, schemaFilter: 'billing' }, schema).schemaFilter).toBeNull()
    expect(reconcileSelection({ ...state, selectedTableId: null, selectedRelationId: null }, schema).inspectorOpen).toBe(true)
  })
})
