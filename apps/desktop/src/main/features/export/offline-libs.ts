// [MIN-P1a] HTML xuất ra (đồ thị vis-network, callflow Mermaid) do engine sinh còn trỏ CDN: mở bằng trình duyệt
// khi không có mạng là trang trắng. Main chép đúng thư viện đã đóng gói kèm app (`resources/graph-pages`,
// cùng bảng URL mà lớp phục vụ trang trong app dùng) vào `nexgraph-libs/` cạnh tệp và đổi `src` sang đường
// dẫn tương đối. Bỏ `integrity`/`crossorigin` của thẻ đó: tệp `file://` có origin null, kiểm CORS làm trình
// duyệt chặn script; tệp chép từ bản đóng gói đã kiểm byte ở smoke `graph-pages`.
import { copyFile, mkdir, readFile, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { LIB_URLS } from '../graph-pages/pages'

export const OFFLINE_LIBS_DIR = 'nexgraph-libs'

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

/** Đổi `<script src="https://…">` của thư viện đã biết thành tệp cục bộ; trả HTML mới và tên tệp cần chép. */
export function localizeLibScripts(html: string): { html: string; libs: string[] } {
  const libs: string[] = []
  for (const [host, paths] of Object.entries(LIB_URLS)) {
    for (const [path, file] of Object.entries(paths)) {
      const url = `https://${host}${path}`
      const tag = new RegExp(`<script\\b[^>]*\\bsrc=(["'])${escapeRe(url)}\\1[^>]*>`, 'gi')
      html = html.replace(tag, (match) => {
        if (!libs.includes(file)) libs.push(file)
        return match
          .replace(url, `${OFFLINE_LIBS_DIR}/${file}`)
          .replace(/\s+integrity=(["'])[^"']*\1/i, '')
          .replace(/\s+crossorigin(=(["'])[^"']*\2)?/i, '')
      })
    }
  }
  return { html, libs }
}

/** Xử lý các tệp `.html` trong kết quả xuất. Thiếu thư viện đóng gói thì giữ nguyên tệp (vẫn chạy khi có mạng). */
export async function bundleOfflineLibs(files: string[], libsDir: string): Promise<void> {
  for (const file of files) {
    if (!file.toLowerCase().endsWith('.html')) continue
    let original: string
    try {
      original = await readFile(file, 'utf8')
    } catch {
      continue
    }
    const { html, libs } = localizeLibScripts(original)
    if (libs.length === 0) continue
    const target = join(dirname(file), OFFLINE_LIBS_DIR)
    try {
      await mkdir(target, { recursive: true })
      for (const lib of libs) await copyFile(join(libsDir, basename(lib)), join(target, basename(lib)))
    } catch {
      continue
    }
    await writeFile(file, html, 'utf8')
  }
}
