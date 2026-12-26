import { describe, expect, it } from 'vitest'
import { checkPythonPackageMetadata, evaluateLicenseExpression } from '../../../tools/ci/check-licenses.mjs'

describe('check-licenses.mjs policy enforcement', () => {
  it('chặn giấy phép trống, UNSPECIFIED, UNKNOWN, NONE và SEE LICENSE chưa phân giải', () => {
    for (const bad of ['', '   ', 'UNSPECIFIED', 'UNKNOWN', 'NONE', 'UNLICENSED', 'SEE LICENSE IN LICENSE.txt']) {
      expect(evaluateLicenseExpression(bad).allowed, bad).toBe(false)
    }
  })

  it('chặn AGPL, GPL không có linking exception, SSPL và PolyForm', () => {
    for (const bad of ['AGPL-3.0-only', 'GPL-3.0-or-later', 'SSPL-1.0', 'PolyForm-Noncommercial-1.0.0', 'MIT AND AGPL-3.0-only']) {
      expect(evaluateLicenseExpression(bad).allowed, bad).toBe(false)
    }
  })

  it('chấp nhận giấy phép hợp lệ (MIT/Apache/BSD/MPL/LGPL, OR có nhánh sạch, GPL WITH linking exception)', () => {
    for (const ok of ['MIT', 'Apache-2.0', 'BSD-3-Clause', 'MPL-2.0', 'LGPL-2.1-or-later', 'EPL-2.0 OR GPL-3.0-or-later', 'GPL-2.0-only WITH Classpath-exception-2.0']) {
      expect(evaluateLicenseExpression(ok).allowed, ok).toBe(true)
    }
  })

  it('Python metadata: chấp nhận License: UNKNOWN nếu có OSI classifier sạch, từ chối nếu thiếu cả hai', () => {
    expect(
      checkPythonPackageMetadata({
        name: 'legacy-pkg',
        version: '1.0.0',
        licenseExpression: '',
        license: 'UNKNOWN',
        classifiers: ['License :: OSI Approved :: MIT License']
      }).allowed
    ).toBe(true)
    expect(
      checkPythonPackageMetadata({
        name: 'no-license-pkg',
        version: '1.0.0',
        licenseExpression: '',
        license: 'UNKNOWN',
        classifiers: []
      }).allowed
    ).toBe(false)
  })
})
