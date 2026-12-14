// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../../shared/lib/locale'
import {
  DB_MODES,
  DB_MODE_GROUPS,
  DEFAULT_DB_MODE,
  modeStorageKey,
  readStoredMode,
  storeMode
} from './dbModes'

afterEach(() => {
  setLocale('vi')
  localStorage.clear()
  vi.restoreAllMocks()
})

const MODES = [{ id: 'a' }, { id: 'b' }, { id: 'c' }] as const

describe('danh sách chế độ (DB_MODES)', () => {
  it('mặc định là ERD vật lý, id không trùng và mỗi chế độ thuộc một nhóm đã khai báo', () => {
    expect(DEFAULT_DB_MODE).toBe('physical')
    expect(DB_MODES.map((m) => m.id)).toContain(DEFAULT_DB_MODE)
    expect(new Set(DB_MODES.map((m) => m.id)).size).toBe(DB_MODES.length)
    const groups = new Set(DB_MODE_GROUPS.map((g) => g.id))
    expect(groups.size).toBe(DB_MODE_GROUPS.length)
    for (const mode of DB_MODES) expect(groups.has(mode.group), mode.id).toBe(true)
  })

  it('UML class nằm ngay sau ERD khái niệm (nhóm Cấu trúc, vẽ canvas); Thống kê ở cuối nhóm Tài liệu (không canvas)', () => {
    const ids = DB_MODES.map((m) => m.id)
    expect(ids.indexOf('uml')).toBe(ids.indexOf('conceptual') + 1)
    expect(ids[ids.length - 1]).toBe('stats')
    const byId = (id: string) => DB_MODES.find((m) => m.id === id)
    expect(byId('uml')).toMatchObject({ group: 'structure', canvas: true })
    expect(byId('stats')).toMatchObject({ group: 'docs', canvas: false })
  })

  it('nhãn và gợi ý theo ngôn ngữ hiện tại (vi/en), gợi ý bắt đầu bằng "Dùng khi"', () => {
    const physical = DB_MODES.find((m) => m.id === 'physical')
    expect(physical).toBeDefined()
    expect(physical?.label()).toBe('ERD vật lý')
    expect(physical?.hint()).toMatch(/^Dùng khi:/)
    setLocale('en')
    expect(physical?.label()).toBe('Physical ERD')
    expect(physical?.hint()).toMatch(/^Use when:/)
    expect(DB_MODE_GROUPS.map((g) => g.label())).toEqual(['Structure', 'Behavior & source code', 'Documentation'])
  })
})

describe('ghi nhớ chế độ theo dự án', () => {
  it('khoá lưu theo từng dự án', () => {
    expect(modeStorageKey('p1')).toBe('nexgraph.db.mode:p1')
    expect(modeStorageKey('p2')).not.toBe(modeStorageKey('p1'))
  })

  it('chưa lưu gì thì trả chế độ mặc định', () => {
    expect(readStoredMode('p1', MODES, 'a')).toBe('a')
  })

  it('đọc lại đúng chế độ đã lưu, tách riêng từng dự án', () => {
    storeMode('p1', 'b')
    storeMode('p2', 'c')
    expect(readStoredMode('p1', MODES, 'a')).toBe('b')
    expect(readStoredMode('p2', MODES, 'a')).toBe('c')
    expect(readStoredMode('p3', MODES, 'a')).toBe('a')
  })

  it('giá trị đã lưu không còn trong danh sách (chế độ bị gỡ/đổi tên) thì quay về mặc định', () => {
    localStorage.setItem(modeStorageKey('p1'), 'da-bi-go')
    expect(readStoredMode('p1', MODES, 'a')).toBe('a')
  })

  it('localStorage bị chặn (đọc hoặc ghi ném lỗi) không làm hỏng giao diện', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => {
      throw new Error('blocked')
    })
    expect(readStoredMode('p1', MODES, 'a')).toBe('a')
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota')
    })
    expect(() => storeMode('p1', 'b')).not.toThrow()
  })
})
