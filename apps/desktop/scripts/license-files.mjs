// Kiểm tệp giấy phép trong bản đóng gói (P3-8.2). electron-builder chép `extraResources` vào
// Contents/Resources (macOS) hoặc resources/ (Windows, Linux), không vào app.asar.
import { readFileSync, statSync } from 'node:fs'
import { join, posix, win32 } from 'node:path'

/** Ba tệp bắt buộc phải có trong bản cài: giấy phép dự án, NOTICE và danh sách phần mềm bên thứ ba. */
export const REQUIRED_LICENSE_FILES = ['THIRD_PARTY_LICENSES.md', 'NOTICE', 'LICENSE']

/** Thông báo bắt buộc phải có trong THIRD_PARTY_LICENSES.md của bản cài (PyAV + FFmpeg LGPL-only, không GPL). */
export const REQUIRED_LICENSE_NOTICES = [
  { label: 'PyAV + FFmpeg 8.1.3 LGPL-only', marker: '## PyAV (`av` 18.1.1) và FFmpeg 8.1.3 LGPL-2.1-or-later (LGPL-only, không GPL)' },
  { label: 'FFmpeg LGPL-2.1-or-later', marker: 'GNU LESSER GENERAL PUBLIC LICENSE' },
  { label: 'FFmpeg macOS arm64 dylib', marker: 'libavcodec.62.28.103.dylib' },
  { label: 'FFmpeg Windows x64 dll', marker: 'avcodec-62-3968f151a059cd106db0fa5df83ee9c5.dll' },
  { label: 'winpthreads Windows', marker: 'libwinpthread-1.dll' }
]

/** Thư mục tài nguyên của bản đã đóng gói, đúng như electron-builder xếp `extraResources`.
 *  Dùng `join` của chính nền tảng đích (win32/posix) để kết quả không phụ thuộc máy đang chạy. */
export function resourcesDir(appDir, platform = process.platform) {
  const path = platform === 'win32' ? win32 : posix
  return platform === 'darwin' ? path.join(appDir, 'Contents', 'Resources') : path.join(appDir, 'resources')
}

/** Tên các tệp còn thiếu (hoặc rỗng 0 byte) trong thư mục tài nguyên của bản đóng gói. */
export function missingLicenseFiles(appDir, platform = process.platform) {
  const dir = resourcesDir(appDir, platform)
  return REQUIRED_LICENSE_FILES.filter((name) => {
    try {
      return statSync(join(dir, name)).size === 0
    } catch {
      return true
    }
  })
}

/** Ném lỗi liệt kê đủ tệp thiếu để CI `package` đỏ ngay, thay vì phát hành bản thiếu giấy phép. */
export function assertLicenseFiles(appDir, platform = process.platform) {
  const missing = missingLicenseFiles(appDir, platform)
  if (missing.length > 0) {
    throw new Error(`Bản đóng gói thiếu tệp giấy phép trong ${resourcesDir(appDir, platform)}: ${missing.join(', ')}`)
  }
}

/** Tên các thông báo giấy phép còn thiếu trong THIRD_PARTY_LICENSES.md của bản đóng gói. */
export function missingLicenseNotices(appDir, platform = process.platform) {
  let text = ''
  try {
    text = readFileSync(join(resourcesDir(appDir, platform), 'THIRD_PARTY_LICENSES.md'), 'utf8')
  } catch {
    return REQUIRED_LICENSE_NOTICES.map(({ label }) => label)
  }
  return REQUIRED_LICENSE_NOTICES.filter(({ marker }) => !text.includes(marker)).map(({ label }) => label)
}

/** Ném lỗi nếu bản cài thiếu thông báo FFmpeg LGPL-only/PyAV/winpthreads dù tệp manifest vẫn tồn tại. */
export function assertLicenseNotices(appDir, platform = process.platform) {
  const missing = missingLicenseNotices(appDir, platform)
  if (missing.length > 0) {
    throw new Error(`THIRD_PARTY_LICENSES.md của bản đóng gói thiếu thông báo giấy phép: ${missing.join(', ')}`)
  }
}
