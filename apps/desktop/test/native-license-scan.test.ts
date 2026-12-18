import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { assertCleanNativeLicenses, isGplLicenseDeclaration, readAvcodecLicense, scanNativeLicenses } from '../scripts/native-license-scan.mjs'

let root = ''
const write = (rel: string, text: string) => { const file = join(root, rel); mkdirSync(dirname(file), { recursive: true }); writeFileSync(file, text) }
const scan = () => scanNativeLicenses(root)

beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'ng-native-lic-')) })
afterEach(() => rmSync(root, { recursive: true, force: true }))

describe('quét giấy phép native engine đóng gói (LGPL-only)', () => {
  it('chấp nhận libavcodec tự khai LGPL 2.1+ trên macOS và LGPL 3 trên Windows', () => {
    write('av/.dylibs/libavcodec.62.28.103.dylib', 'junk libavcodec license: LGPL version 2.1 or later\u0000tail')
    write('av/.dylibs/libavutil.60.26.103.dylib', 'libavutil license: LGPL version 2.1 or later')
    expect(readAvcodecLicense(join(root, 'av/.dylibs/libavcodec.62.28.103.dylib'))).toBe('LGPL version 2.1 or later')
    expect(scan()).toMatchObject({ files: 2, findings: [], avcodec: [{ file: 'av/.dylibs/libavcodec.62.28.103.dylib', license: 'LGPL version 2.1 or later' }] })
    expect(() => assertCleanNativeLicenses(root)).not.toThrow()
    const win = mkdtempSync(join(tmpdir(), 'ng-native-win-'))
    try {
      mkdirSync(join(win, 'av.libs'), { recursive: true })
      writeFileSync(join(win, 'av.libs/avcodec-62-abc.dll'), 'libavcodec license: LGPL version 2.1 or later\u0000')
      expect(assertCleanNativeLicenses(win).avcodec[0].license).toContain('LGPL version 2.1')
    } finally { rmSync(win, { recursive: true, force: true }) }
  })

  it('FAIL khi còn libx264/libx265/libpostproc trong engine (kể cả bản sao _internal)', () => {
    write('av/.dylibs/libavcodec.62.28.103.dylib', 'libavcodec license: LGPL version 2.1 or later')
    write('_internal/libx264.165.dylib', 'MZ')
    // PyInstaller tạo symlink top-level (không phải tệp thường) trỏ vào av/.dylibs; vẫn phải bị bắt.
    symlinkSync(join('av/.dylibs/libx264.165.dylib'), join(root, 'libx264.165.dylib'))
    write('av.libs/libx265-02d87303.dll', 'MZ')
    write('av/.dylibs/libpostproc.57.dylib', 'MZ')
    const result = scan()
    expect(result.findings.map((f) => `${f.code}:${f.file}`)).toEqual(expect.arrayContaining([
      'GPL_COMPONENT_NAME:_internal/libx264.165.dylib',
      'GPL_COMPONENT_NAME:libx264.165.dylib',
      'GPL_COMPONENT_NAME:av.libs/libx265-02d87303.dll',
      'GPL_COMPONENT_NAME:av/.dylibs/libpostproc.57.dylib'
    ]))
    expect(() => assertCleanNativeLicenses(root)).toThrow(/GPL_COMPONENT_NAME.*x264/)
  })

  it('FAIL khi libavcodec tự khai GPL (không nhầm LGPL)', () => {
    expect(isGplLicenseDeclaration('GPL version 3 or later')).toBe(true)
    expect(isGplLicenseDeclaration('GNU General Public License')).toBe(true)
    expect(isGplLicenseDeclaration('LGPL version 2.1 or later')).toBe(false)
    expect(isGplLicenseDeclaration('LGPL version 3 or later')).toBe(false)
    write('av/.dylibs/libavcodec.62.28.103.dylib', 'libavcodec license: GPL version 3 or later\u0000')
    const result = scan()
    expect(result.findings).toEqual([{ file: 'av/.dylibs/libavcodec.62.28.103.dylib', code: 'AVCODEC_GPL_LICENSE', detail: 'GPL version 3 or later' }])
    expect(() => assertCleanNativeLicenses(root)).toThrow(/AVCODEC_GPL_LICENSE/)
  })

  it('FAIL khi thiếu chuỗi license trong libavcodec hoặc không có libavcodec', () => {
    write('av/.dylibs/libavcodec.62.28.103.dylib', 'MZ no marker')
    expect(scan().findings.map((f) => f.code)).toContain('AVCODEC_LICENSE_MISSING')
    rmSync(join(root, 'av'), { recursive: true, force: true })
    write('av.libs/libavutil-60-abc.dll', 'libavutil license: LGPL version 2.1 or later')
    expect(scan().findings.map((f) => f.code)).toContain('AVCODEC_NOT_FOUND')
    expect(() => assertCleanNativeLicenses(root)).toThrow(/AVCODEC_NOT_FOUND/)
  })
})
