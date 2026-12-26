import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { IndexOptionsStore } from '../src/main/features/indexing/index-options'

let dir: string
let file: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'ng-index-options-'))
  file = join(dir, 'index-options.json')
})
afterEach(() => rmSync(dir, { recursive: true, force: true }))

describe('IndexOptionsStore', () => {
  it('Index lại không gửi lựa chọn thì dùng bản đã nhớ theo dự án (A3 #7)', () => {
    const store = new IndexOptionsStore(file)
    expect(store.resolve('p1', { exclude: ['dist/'], includeDocs: true, includeMedia: false, includeConfig: true, force: true, workers: 2 }))
      .toEqual({ exclude: ['dist/'], includeDocs: true, includeMedia: false, includeConfig: true, force: true, workers: 2 })
    // Nút "Index lại" gửi {}: lựa chọn dính lấy từ bản nhớ, force là của một lần chạy nên không dính.
    expect(store.resolve('p1', {})).toEqual({ exclude: ['dist/'], includeDocs: true, includeMedia: false, includeConfig: true, workers: 2 })
    // Hộp thoại gửi tường minh thì thắng bản nhớ và trở thành bản nhớ mới.
    expect(store.resolve('p1', { includeDocs: false, includeMedia: false }))
      .toEqual({ exclude: ['dist/'], includeDocs: false, includeMedia: false, includeConfig: true, workers: 2 })
    expect(new IndexOptionsStore(file).remembered('p1')).toEqual({ exclude: ['dist/'], includeDocs: false, includeMedia: false, includeConfig: true, workers: 2 })
  })

  it('không dính sang dự án khác và xoá được khi gỡ dự án', () => {
    const store = new IndexOptionsStore(file)
    store.resolve('p1', { includeDocs: true })
    expect(store.resolve('p2', {})).toEqual({})
    expect(store.remembered('p2')).toBeNull()
    store.forget('p1')
    expect(store.remembered('p1')).toBeNull()
  })

  it('bỏ trống lựa chọn một lần không xoá bản nhớ (chỉ ghi khoá được gửi)', () => {
    const store = new IndexOptionsStore(file)
    store.resolve('p1', { includeDocs: true, includeConfig: true, workers: 4 })
    expect(store.resolve('p1', { workers: undefined, force: false }))
      .toEqual({ includeDocs: true, includeConfig: true, workers: 4, force: false })
  })

  it('nhớ cờ graphifyCompat theo dự án và tắt tường minh được (P1)', () => {
    const store = new IndexOptionsStore(file)
    expect(store.resolve('p1', { graphifyCompat: true })).toEqual({ graphifyCompat: true })
    expect(store.resolve('p1', {})).toEqual({ graphifyCompat: true })
    expect(store.resolve('p1', { graphifyCompat: false })).toEqual({ graphifyCompat: false })
    expect(new IndexOptionsStore(file).remembered('p1')).toEqual({ graphifyCompat: false })
  })

  it('trường sai kiểu bị bỏ riêng, trường đúng vẫn giữ và không ném (review-50 M2)', () => {
    writeFileSync(file, JSON.stringify({ p1: { includeDocs: true, exclude: 'notarray', workers: 'abc',
      includeConfig: false, includeMedia: 1, evil: 'x' } }))
    const store = new IndexOptionsStore(file)
    expect(store.remembered('p1')).toEqual({ includeDocs: true, includeConfig: false })
    expect(() => store.resolve('p1', {})).not.toThrow()
    expect(store.resolve('p1', {})).toEqual({ includeDocs: true, includeConfig: false })
  })

  it('1D: nhớ whisperModel hợp lệ theo dự án và bỏ qua giá trị lạ', () => {
    const store = new IndexOptionsStore(file)
    expect(store.resolve('p1', { includeMedia: true, whisperModel: 'base' })).toEqual({ includeMedia: true, whisperModel: 'base' })
    expect(store.resolve('p1', {})).toEqual({ includeMedia: true, whisperModel: 'base' })
    writeFileSync(file, JSON.stringify({ p1: { whisperModel: 'invalid-model', includeMedia: true } }))
    expect(new IndexOptionsStore(file).remembered('p1')).toEqual({ includeMedia: true })
  })

  it('P1-03: nhớ policyExclude/includeGlobs/existingScipPath, xoá được workers=0 & existingScipPath="" và chặn prototype key', () => {
    const store = new IndexOptionsStore(file)
    expect(store.resolve('p1', {
      policyExclude: ['secrets/**'],
      includeGlobs: ['src/**'],
      precisionMode: 'scip',
      existingScipPath: 'index.scip',
      scipFallbackToStandard: false,
      workers: 4
    })).toEqual({
      policyExclude: ['secrets/**'],
      includeGlobs: ['src/**'],
      precisionMode: 'scip',
      existingScipPath: 'index.scip',
      scipFallbackToStandard: false,
      workers: 4
    })

    // Xoá tường minh workers (0) và existingScipPath (''), chuyển lại standard
    expect(store.resolve('p1', { precisionMode: 'standard', workers: 0, existingScipPath: '' })).toEqual({
      policyExclude: ['secrets/**'],
      includeGlobs: ['src/**'],
      precisionMode: 'standard',
      scipFallbackToStandard: false
    })
    expect(new IndexOptionsStore(file).remembered('p1')).toEqual({
      policyExclude: ['secrets/**'],
      includeGlobs: ['src/**'],
      precisionMode: 'standard',
      scipFallbackToStandard: false
    })

    // Không cho phép đọc/ghi khóa prototype
    expect(store.remembered('__proto__')).toBeNull()
    expect(store.remembered('constructor')).toBeNull()
  })
})
