// [MIN-P1a] HTML xuất ra (đồ thị vis-network, callflow Mermaid) do engine sinh còn trỏ CDN: mở bằng trình duyệt
// khi không có mạng là trang trắng. Main chép đúng thư viện đã đóng gói kèm app (`resources/graph-pages`,
// cùng bảng URL mà lớp phục vụ trang trong app dùng) vào `nexgraph-libs/` cạnh tệp và đổi `src` sang đường
// dẫn tương đối. Thẻ cục bộ bỏ `integrity`/`crossorigin` (tệp `file://` có origin null, kiểm CORS làm trình
// duyệt chặn script; tệp chép từ bản đóng gói đã kiểm byte ở smoke `graph-pages`).
//
// Ngay sau thẻ cục bộ là một dòng dự phòng: thư viện chưa nạp (HTML gửi lẻ không kèm thư mục, hoặc xem trong
// app qua `nxpage://` vốn không phục vụ thư mục con) thì ghi lại đúng thẻ CDN gốc, còn nguyên `integrity`.
import { randomBytes } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, mkdir, readFile, readdir, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { LIB_URLS } from '../graph-pages/pages'

export const OFFLINE_LIBS_DIR = 'nexgraph-libs'

/** Biến toàn cục mỗi thư viện tạo ra (kiểm đã nạp) và tiền tố tệp giấy phép trong `resources/graph-pages`. */
const LIB_INFO: Record<string, { global: string; license: string }> = {
  'vis-network-9.1.6.min.js': { global: 'vis', license: 'LICENSE-vis-network-' },
  'mermaid-11.min.js': { global: 'mermaid', license: 'LICENSE-mermaid-' },
  'd3.v7.min.js': { global: 'd3', license: 'LICENSE-d3-' }
}

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/**
 * Đổi `<script src="https://…"></script>` của thư viện đã biết thành tệp cục bộ kèm dự phòng CDN.
 * `only`: chỉ đổi các tệp này (tệp không chép được thì giữ thẻ CDN). Trả HTML mới và tên tệp đã dùng.
 */
export function localizeLibScripts(html: string, only?: ReadonlySet<string>): { html: string; libs: string[] } {
  const libs: string[] = []
  for (const [host, paths] of Object.entries(LIB_URLS)) {
    for (const [path, file] of Object.entries(paths)) {
      const info = LIB_INFO[file]
      if (!info || (only && !only.has(file))) continue
      const url = `https://${host}${path}`
      const tag = new RegExp(`<script\\b[^>]*\\bsrc=(["'])${escapeRe(url)}\\1[^>]*>\\s*</script>`, 'gi')
      html = html.replace(tag, (original) => {
        if (!libs.includes(file)) libs.push(file)
        const fallback = JSON.stringify(original).replace(/<\//g, '<\\/')
        return `<script src="${OFFLINE_LIBS_DIR}/${file}"></script>` +
          `<script>window.${info.global}||document.write(${fallback})</script>`
      })
    }
  }
  return { html, libs }
}

const sameBytes = async (a: string, b: string): Promise<boolean> => {
  try {
    return (await readFile(a)).equals(await readFile(b))
  } catch {
    return false
  }
}

/** Chép `from` sang `to` nếu chưa có; đã có thì chỉ nhận khi trùng byte — không ghi đè tệp của người dùng. */
async function place(from: string, to: string): Promise<boolean> {
  try {
    await copyFile(from, to, constants.COPYFILE_EXCL)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false
    return sameBytes(from, to)
  }
}

/** Ghi qua tệp tạm cùng thư mục rồi đổi tên: lỗi giữa chừng không để lại HTML cụt. */
async function writeAtomic(file: string, content: string): Promise<void> {
  const temp = join(dirname(file), `.${basename(file)}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    await writeFile(temp, content, 'utf8')
    await rename(temp, file)
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  }
}

/** Xử lý các tệp `.html` trong kết quả xuất. Thư viện nào không đặt được thì thẻ đó giữ URL CDN như trước. */
export async function bundleOfflineLibs(files: string[], libsDir: string): Promise<void> {
  let licenses: string[] = []
  try {
    licenses = (await readdir(libsDir)).filter((name) => name.startsWith('LICENSE-'))
  } catch { /* thiếu thư mục đóng gói: place() bên dưới cũng lỗi, HTML giữ nguyên */ }
  for (const file of files) {
    if (!file.toLowerCase().endsWith('.html')) continue
    let original: string
    try {
      original = await readFile(file, 'utf8')
    } catch {
      continue
    }
    const wanted = localizeLibScripts(original).libs
    if (wanted.length === 0) continue
    const target = join(dirname(file), OFFLINE_LIBS_DIR)
    const placed = new Set<string>()
    try {
      await mkdir(target, { recursive: true })
    } catch {
      continue
    }
    for (const lib of wanted) {
      if (!(await place(join(libsDir, basename(lib)), join(target, basename(lib))))) continue
      placed.add(lib)
      // Apache-2.0/MIT/ISC buộc kèm thông báo giấy phép khi phân phối lại.
      for (const license of licenses.filter((name) => name.startsWith(LIB_INFO[lib].license)))
        await place(join(libsDir, license), join(target, license))
    }
    if (placed.size === 0) continue
    await writeAtomic(file, localizeLibScripts(original, placed).html)
  }
}
