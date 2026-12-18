import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, posix, win32 } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { REQUIRED_LICENSE_FILES, REQUIRED_LICENSE_NOTICES, assertLicenseFiles, assertLicenseNotices, missingLicenseFiles, missingLicenseNotices, resourcesDir } from '../scripts/license-files.mjs'

let root = ''
const appDir = () => join(root, 'NexGraph.app')
const write = (name: string, size = 10) => writeFileSync(join(resourcesDir(appDir(), 'darwin'), name), '#'.repeat(size))
const manifest = () => REQUIRED_LICENSE_NOTICES.map(({ marker }) => marker).join('\n')

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ng-license-'))
  mkdirSync(resourcesDir(appDir(), 'darwin'), { recursive: true })
})
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('license-files: tệp giấy phép trong gói cài (P3-8.2)', () => {
  it('macOS đọc Contents/Resources, Windows đọc resources/ (đúng dấu phân cách của nền tảng)', () => {
    // So với join của chính nền tảng đang mô phỏng, không so chuỗi POSIX cứng: trên Windows
    // `join` của máy trả `\` nên test cũ đỏ dù mã sản phẩm đúng (QA #63, Important 1).
    expect(resourcesDir('/x/NexGraph.app', 'darwin')).toBe(posix.join('/x/NexGraph.app', 'Contents', 'Resources'))
    expect(resourcesDir('C:\\x\\win-unpacked', 'win32')).toBe(win32.join('C:\\x\\win-unpacked', 'resources'))
    expect(resourcesDir('C:\\x\\win-unpacked', 'win32')).not.toContain('/')
    expect(resourcesDir('/x/NexGraph.app', 'darwin')).not.toContain('\\')
  })

  it('báo đủ cả ba tệp khi Resources rỗng (lỗi RC2)', () => {
    expect(missingLicenseFiles(appDir(), 'darwin')).toEqual([...REQUIRED_LICENSE_FILES])
    expect(() => assertLicenseFiles(appDir(), 'darwin')).toThrow(/THIRD_PARTY_LICENSES\.md.*NOTICE.*LICENSE/)
  })

  it('báo tệp rỗng 0 byte là thiếu', () => {
    for (const name of REQUIRED_LICENSE_FILES) write(name)
    write('NOTICE', 0)
    expect(missingLicenseFiles(appDir(), 'darwin')).toEqual(['NOTICE'])
  })

  it('đủ ba tệp có nội dung thì qua', () => {
    for (const name of REQUIRED_LICENSE_FILES) write(name)
    expect(missingLicenseFiles(appDir(), 'darwin')).toEqual([])
    expect(() => assertLicenseFiles(appDir(), 'darwin')).not.toThrow()
  })

  it('manifest thiếu thông báo FFmpeg/PyAV/x264/x265 thì báo đủ nhãn', () => {
    for (const name of REQUIRED_LICENSE_FILES) write(name)
    expect(missingLicenseNotices(appDir(), 'darwin')).toEqual(REQUIRED_LICENSE_NOTICES.map(({ label }) => label))
    expect(() => assertLicenseNotices(appDir(), 'darwin')).toThrow(/PyAV \+ FFmpeg 8\.1\.3 LGPL-only.*winpthreads Windows/)
  })

  it('manifest có đủ marker FFmpeg/PyAV (macOS + Windows) thì qua', () => {
    for (const name of REQUIRED_LICENSE_FILES) write(name)
    writeFileSync(join(resourcesDir(appDir(), 'darwin'), 'THIRD_PARTY_LICENSES.md'), manifest())
    expect(missingLicenseNotices(appDir(), 'darwin')).toEqual([])
    expect(() => assertLicenseNotices(appDir(), 'darwin')).not.toThrow()
  })
})
