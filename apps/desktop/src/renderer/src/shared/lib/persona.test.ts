import { afterEach, describe, expect, it } from 'vitest'
import { getPersona, matchesPersonaKind, matchesPersonaTourKind, setPersona } from './persona'

afterEach(() => setPersona('deep'))

describe('matchesPersonaKind', () => {
  it('deep hiện mọi loại nút', () => {
    expect(matchesPersonaKind('variable', 'deep')).toBe(true)
    expect(matchesPersonaKind('function', 'deep')).toBe(true)
    expect(matchesPersonaKind('test', 'deep')).toBe(true)
  })

  it('overview chỉ hiện khối/tệp/lớp/tuyến chính', () => {
    expect(matchesPersonaKind('file', 'overview')).toBe(true)
    expect(matchesPersonaKind('class', 'overview')).toBe(true)
    expect(matchesPersonaKind('route', 'overview')).toBe(true)
    expect(matchesPersonaKind('function', 'overview')).toBe(false)
    expect(matchesPersonaKind('variable', 'overview')).toBe(false)
  })

  it('learn ẩn biến/kiểu/test/phụ nhưng hiện hàm và phương thức', () => {
    expect(matchesPersonaKind('function', 'learn')).toBe(true)
    expect(matchesPersonaKind('method', 'learn')).toBe(true)
    expect(matchesPersonaKind('variable', 'learn')).toBe(false)
    expect(matchesPersonaKind('type', 'learn')).toBe(false)
    expect(matchesPersonaKind('test', 'learn')).toBe(false)
    expect(matchesPersonaKind('config_key', 'learn')).toBe(false)
  })
})

describe('matchesPersonaTourKind', () => {
  it('overview giữ bước điểm vào/cộng đồng/hub, learn ẩn bước test', () => {
    expect(matchesPersonaTourKind('entry', 'overview')).toBe(true)
    expect(matchesPersonaTourKind('community', 'overview')).toBe(true)
    expect(matchesPersonaTourKind('hub', 'overview')).toBe(true)
    expect(matchesPersonaTourKind('flow', 'overview')).toBe(false)
    expect(matchesPersonaTourKind('tests', 'overview')).toBe(false)
    expect(matchesPersonaTourKind('flow', 'learn')).toBe(true)
    expect(matchesPersonaTourKind('tests', 'learn')).toBe(false)
    expect(matchesPersonaTourKind('tests', 'deep')).toBe(true)
  })
})

describe('persona store', () => {
  it('setPersona đổi giá trị hiện tại cho mọi người nghe', () => {
    setPersona('learn')
    expect(getPersona()).toBe('learn')
    setPersona('overview')
    expect(getPersona()).toBe('overview')
  })
})
