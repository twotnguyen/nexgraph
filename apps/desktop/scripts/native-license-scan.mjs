// Quét thư viện native trong engine đã đóng gói: cấm libx264/libx265/libpostproc và libavcodec tự khai GPL (không phải LGPL).
import { readdirSync, readFileSync } from 'node:fs'
import { basename, join, relative, sep } from 'node:path'

/** Tên tệp thư viện native (macOS .dylib, Linux/Android .so, Windows .dll). */
export const NATIVE_LIBRARY_EXT = /\.(?:dylib|so|dll)$/i
/** Thành phần GPL không được phép đi kèm (x264/x265/libpostproc; bắt cả tên có hậu tố/phiên bản). */
export const GPL_NATIVE_NAME = /(?:^|[^a-z0-9])(?:lib)?(?:x264|x265|postproc)(?:[^a-z0-9]|$)/i
/** Tệp libavcodec cần đọc chuỗi tự khai giấy phép. */
export const AVCODEC_NAME = /^(?:libavcodec[.\-_]|avcodec[-_.])/i

function walk(root) {
  const out = []
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const full = join(root, entry.name)
    if (entry.isDirectory()) out.push(...walk(full))
    // Kể cả symlink (PyInstaller tạo symlink top-level trỏ vào av/.dylibs): tên GPL vẫn phải bị bắt.
    else if ((entry.isFile() || entry.isSymbolicLink()) && NATIVE_LIBRARY_EXT.test(entry.name)) out.push(full)
  }
  return out
}

/** Chuỗi `libavcodec license: ...` nhúng trong binary (Latin-1, cắt tại NUL/xuống dòng). */
export function readAvcodecLicense(file) {
  const data = readFileSync(file).toString('latin1')
  const match = data.match(/libavcodec license:\s*([^\x00\r\n]{0,120})/i)
  return match ? match[1].replace(/\s+/g, ' ').trim() : null
}

/** `GPL` trần (không phải LGPL) trong tự khai giấy phép — FAIL. */
export function isGplLicenseDeclaration(declaration) {
  const cleaned = declaration.replace(/\bLGPL\b/gi, ' ').replace(/\bLesser General Public License\b/gi, ' ')
  return /\bGPL\b/i.test(cleaned) || /\bGNU General Public License\b/i.test(cleaned)
}

/** Quét đệ quy thư mục engine; trả danh sách tệp native, avcodec đã xác minh và findings vi phạm. */
export function scanNativeLicenses(root, { requireAvcodec = true } = {}) {
  const files = walk(root)
  const findings = []
  const avcodec = []
  let avcodecFiles = 0
  for (const full of files) {
    // Luôn báo đường dẫn dạng POSIX để log và kết quả giống nhau trên macOS và Windows.
    const rel = relative(root, full).split(sep).join('/')
    const name = basename(full)
    if (GPL_NATIVE_NAME.test(name)) findings.push({ file: rel, code: 'GPL_COMPONENT_NAME', detail: name })
    if (AVCODEC_NAME.test(name)) {
      avcodecFiles += 1
      const license = readAvcodecLicense(full)
      if (!license) findings.push({ file: rel, code: 'AVCODEC_LICENSE_MISSING', detail: 'không thấy chuỗi libavcodec license:' })
      else if (isGplLicenseDeclaration(license)) findings.push({ file: rel, code: 'AVCODEC_GPL_LICENSE', detail: license })
      else avcodec.push({ file: rel, license })
    }
  }
  if (requireAvcodec && avcodecFiles === 0) findings.push({ file: '.', code: 'AVCODEC_NOT_FOUND', detail: 'không có libavcodec/avcodec-*.dll để xác minh' })
  return { files: files.length, avcodec, findings }
}

/** Ném lỗi rõ ràng nếu engine đóng gói còn thư viện GPL hoặc libavcodec khai GPL/không xác định. */
export function assertCleanNativeLicenses(root) {
  const result = scanNativeLicenses(root)
  if (result.findings.length > 0) {
    const detail = result.findings.slice(0, 12).map((f) => `${f.code} ${f.file}${f.detail ? ` (${f.detail})` : ''}`).join('; ')
    throw new Error(`Engine đóng gói còn thư viện GPL/không đạt giấy phép native: ${detail}`)
  }
  return result
}
