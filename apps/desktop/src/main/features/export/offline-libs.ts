// [MIN-P1a] HTML xuất ra (đồ thị vis-network, callflow Mermaid) do engine sinh còn trỏ CDN: mở bằng trình duyệt
// khi không có mạng là trang trắng. Main chép đúng thư viện đã đóng gói kèm app (`resources/graph-pages`,
// cùng bảng URL mà lớp phục vụ trang trong app dùng) vào `nexgraph-libs/` cạnh tệp và đổi `src` sang đường
// dẫn tương đối. Thẻ cục bộ bỏ `integrity`/`crossorigin` (tệp `file://` có origin null, kiểm CORS làm trình
// duyệt chặn script; tệp chép từ bản đóng gói đã kiểm byte ở smoke `graph-pages`).
//
// Ngay sau thẻ cục bộ là một dòng dự phòng: thư viện chưa nạp (HTML gửi lẻ không kèm thư mục, hoặc xem trong
// app qua `nxpage://` vốn không phục vụ thư mục con) thì ghi lại đúng thẻ CDN gốc, còn nguyên `integrity`.
import { randomBytes } from 'node:crypto'
import { constants, type Stats } from 'node:fs'
import { copyFile, lstat, mkdir, readdir, readFile, rename, unlink, writeFile } from 'node:fs/promises'
import { basename, dirname, join } from 'node:path'
import { FsError, isWithin } from '../../platform/project-fs'
import { LIB_URLS } from '../graph-pages/pages'

export const OFFLINE_LIBS_DIR = 'nexgraph-libs'

/** Biến toàn cục mỗi thư viện tạo ra (kiểm đã nạp) và tiền tố tệp giấy phép trong `resources/graph-pages`. */
const LIB_INFO: Record<string, { global: string; license: string }> = {
  'vis-network-9.1.6.min.js': { global: 'vis', license: 'LICENSE-vis-network-' },
  'mermaid-11.min.js': { global: 'mermaid', license: 'LICENSE-mermaid-' },
  'd3.v7.min.js': { global: 'd3', license: 'LICENSE-d3-' }
}

const KNOWN_LIB_FILES = new Set(Object.keys(LIB_INFO))
const STANDARD_XMLNS_RE =
  /\bxmlns(?::[a-z0-9_-]+)?\s*=\s*(?:"https?:\/\/(?:www\.w3\.org\/(?:2000\/svg|1999\/xlink|1999\/xhtml|2001\/XMLSchema(?:-instance)?)|schemas\.xmlsoap\.org\/[^"]*)"|'https?:\/\/(?:www\.w3\.org\/(?:2000\/svg|1999\/xlink|1999\/xhtml|2001\/XMLSchema(?:-instance)?)|schemas\.xmlsoap\.org\/[^']*)')/gi
const CSS_AT_IMPORT_RE = /@import\s+(?:url\([^)]*\)|"[^"]*"|'[^']*'|[^\s;]+)(?:[^;\n]*);?/gi
const CSS_EXTERNAL_URL_RE = /url\(\s*(['"]?)\s*https?:\/\/[^)]*\)/gi
const EXTERNAL_LINK_TAG_RE = /<link\b[^>]*\bhref\s*=\s*(["'])\s*(?:https?:)?\/\/[^"']*\1[^>]*>/gi
const EXTERNAL_SCRIPT_TAG_RE = /<script\b[^>]*\bsrc\s*=\s*(["'])\s*(?:https?:)?\/\/[^"']*\1[^>]*>\s*<\/script>/gi
const HTTP_URL_RE = /https?:\/\/[^\s"'<>`)]*/gi
const PROTO_REL_ATTR_RE = /\b(?:src|href|xlink:href)\s*=\s*(["'])\s*\/\/[^"']*\1/gi
const LOCAL_LIB_SCRIPT_RE = /<script\b[^>]*\bsrc\s*=\s*(["'])(?:\.?\/?(?:nexgraph-libs|_libs)\/([^/"'<>]+))\1[^>]*>\s*<\/script>/gi

const escapeRe = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')

async function lstatOrNull(targetPath: string): Promise<Stats | null> {
  try {
    return await lstat(targetPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function assertNotSymlink(targetPath: string): Promise<void> {
  const st = await lstatOrNull(targetPath)
  if (st?.isSymbolicLink()) {
    throw new FsError('outside_project', `Không cho phép ghi đè symlink: ${targetPath}`)
  }
}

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

/**
 * Biến thể nghiêm ngặt cho G032 I05: đổi `<script src="https://…">` sang `nexgraph-libs/<file>`
 * và KHÔNG nhúng thẻ CDN dự phòng vào HTML xuất ngoại tuyến.
 */
export function localizeLibScriptsStrict(html: string, only?: ReadonlySet<string>): { html: string; libs: string[] } {
  const libs: string[] = []
  for (const [host, paths] of Object.entries(LIB_URLS)) {
    for (const [path, file] of Object.entries(paths)) {
      const info = LIB_INFO[file]
      if (!info || (only && !only.has(file))) continue
      const url = `https://${host}${path}`
      const tag = new RegExp(`<script\\b[^>]*\\bsrc=(["'])${escapeRe(url)}\\1[^>]*>\\s*</script>`, 'gi')
      html = html.replace(tag, () => {
        if (!libs.includes(file)) libs.push(file)
        return `<script src="${OFFLINE_LIBS_DIR}/${file}"></script>`
      })
    }
  }
  return { html, libs }
}

/** Loại bỏ mọi `@import` CSS, `url(https://...)`, `<link href="https://...">` và `<script src="https://...">` ngoài. */
export function stripExternalCssImports(content: string): { content: string; removedCount: number } {
  let removedCount = 0
  let next = content.replace(CSS_AT_IMPORT_RE, () => {
    removedCount++
    return ''
  })
  next = next.replace(CSS_EXTERNAL_URL_RE, () => {
    removedCount++
    return 'none'
  })
  next = next.replace(EXTERNAL_LINK_TAG_RE, () => {
    removedCount++
    return ''
  })
  next = next.replace(EXTERNAL_SCRIPT_TAG_RE, () => {
    removedCount++
    return ''
  })
  return { content: next, removedCount }
}

/** Kiểm tra 0 CDN URL / 0 `@import` trong nội dung HTML hoặc SVG xuất ngoại tuyến (G032 I05). */
export function verifyZeroExternalAssets(
  content: string,
  opts?: { allowStandardXmlns?: boolean }
): { clean: boolean; externalUrls: string[]; atImports: string[] } {
  const allowXmlns = opts?.allowStandardXmlns !== false
  const scrubbed = allowXmlns ? content.replace(STANDARD_XMLNS_RE, '') : content
  const externalUrls = Array.from(
    new Set([
      ...(scrubbed.match(HTTP_URL_RE) ?? []),
      ...(scrubbed.match(PROTO_REL_ATTR_RE) ?? [])
    ])
  )
  const atImports = Array.from(new Set(scrubbed.match(/@import\b/gi) ?? []))
  return {
    clean: externalUrls.length === 0 && atImports.length === 0,
    externalUrls,
    atImports
  }
}

async function readBundledLib(libsDir: string, file: string): Promise<string | null> {
  if (!KNOWN_LIB_FILES.has(file) || file.includes('/') || file.includes('\\') || file.includes('..')) {
    return null
  }
  const candidate = join(libsDir, file)
  if (!isWithin(libsDir, candidate)) return null
  const st = await lstatOrNull(candidate)
  if (!st || st.isSymbolicLink() || !st.isFile()) return null
  return readFile(candidate, 'utf8')
}

function escapeInlineScriptBody(js: string): string {
  return js.replace(/<\/script/gi, '<\\/script')
}

/**
 * Nhúng trực tiếp mã thư viện JS nội bộ từ `libsDir` vào HTML tự chứa (0 CDN, 0 `@import`),
 * dùng cho `HTML tự chứa` và `Handout` trong G032 I05.
 */
export async function inlineOfflineLibsHtml(
  html: string,
  libsDir: string,
  opts?: { stripExternal?: boolean; allowStandardXmlns?: boolean }
): Promise<{
  html: string
  inlinedLibs: string[]
  strippedExternalCount: number
  externalUrls: string[]
  atImports: string[]
}> {
  const inlinedLibs: string[] = []
  const libCache = new Map<string, string>()

  const loadLib = async (file: string): Promise<string | null> => {
    if (libCache.has(file)) return libCache.get(file) ?? null
    const text = await readBundledLib(libsDir, file)
    if (text !== null) libCache.set(file, text)
    return text
  }

  let next = html
  for (const [host, paths] of Object.entries(LIB_URLS)) {
    for (const [path, file] of Object.entries(paths)) {
      if (!LIB_INFO[file]) continue
      const url = `https://${host}${path}`
      const tag = new RegExp(`<script\\b[^>]*\\bsrc=(["'])${escapeRe(url)}\\1[^>]*>\\s*</script>`, 'gi')
      if (!tag.test(next)) continue
      const body = await loadLib(file)
      if (body === null) continue
      tag.lastIndex = 0
      next = next.replace(tag, () => {
        if (!inlinedLibs.includes(file)) inlinedLibs.push(file)
        return `<script>/* ${file} */\n${escapeInlineScriptBody(body)}</script>`
      })
    }
  }

  const localMatches = Array.from(next.matchAll(LOCAL_LIB_SCRIPT_RE))
  for (const m of localMatches) {
    const file = m[2]
    if (!KNOWN_LIB_FILES.has(file)) continue
    const body = await loadLib(file)
    if (body === null) continue
    const escaped = `<script>/* ${file} */\n${escapeInlineScriptBody(body)}</script>`
    next = next.replace(m[0], () => {
      if (!inlinedLibs.includes(file)) inlinedLibs.push(file)
      return escaped
    })
  }

  let strippedExternalCount = 0
  if (opts?.stripExternal !== false) {
    const stripped = stripExternalCssImports(next)
    next = stripped.content
    strippedExternalCount = stripped.removedCount
  }

  const verified = verifyZeroExternalAssets(next, { allowStandardXmlns: opts?.allowStandardXmlns })
  return {
    html: next,
    inlinedLibs,
    strippedExternalCount,
    externalUrls: verified.externalUrls,
    atImports: verified.atImports
  }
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
  const fromStat = await lstatOrNull(from)
  if (!fromStat || fromStat.isSymbolicLink() || !fromStat.isFile()) return false
  const toStat = await lstatOrNull(to)
  if (toStat?.isSymbolicLink()) return false
  try {
    await copyFile(from, to, constants.COPYFILE_EXCL)
    return true
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') return false
    return sameBytes(from, to)
  }
}

/** Ghi qua tệp tạm cùng thư mục rồi đổi tên: lỗi/huỷ giữa chừng dọn tạm và giữ nguyên tệp đích cũ. */
async function writeAtomic(file: string, content: string, signal?: AbortSignal): Promise<boolean> {
  await assertNotSymlink(file)
  const temp = join(dirname(file), `.${basename(file)}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    if (signal?.aborted) return false
    await writeFile(temp, content, 'utf8')
    if (signal?.aborted) return false
    await assertNotSymlink(file)
    await rename(temp, file)
    return true
  } catch (error) {
    await unlink(temp).catch(() => {})
    throw error
  } finally {
    await unlink(temp).catch(() => {})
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
      await assertNotSymlink(file)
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

/**
 * Hoàn thiện các tệp `.html` / `.svg` tự chứa cho M3 G032 I05:
 * - Nhúng hoặc nội bộ hóa 100% JS/CSS/font (0 CDN URL, 0 `@import`).
 * - Ghi atomic qua `.tmp`, nếu huỷ (`signal.aborted`) dọn `.tmp` và giữ nguyên đích cũ.
 */
export async function bundleSelfContainedOfflineExport(
  files: string[],
  libsDir: string,
  opts?: { inlineHtmlLibs?: boolean; signal?: AbortSignal }
): Promise<{
  processedFiles: string[]
  inlinedLibs: string[]
  strippedExternalCount: number
  verifiedZeroExternal: boolean
  violations: Array<{ file: string; externalUrls: string[]; atImports: string[] }>
}> {
  const processedFiles: string[] = []
  const inlinedLibs: string[] = []
  let strippedExternalCount = 0
  const violations: Array<{ file: string; externalUrls: string[]; atImports: string[] }> = []

  for (const file of files) {
    if (opts?.signal?.aborted) break
    const lower = file.toLowerCase()
    if (!lower.endsWith('.html') && !lower.endsWith('.svg')) continue
    await assertNotSymlink(file)
    const original = await readFile(file, 'utf8')
    let updated = original

    if (lower.endsWith('.html')) {
      if (opts?.inlineHtmlLibs !== false) {
        const res = await inlineOfflineLibsHtml(original, libsDir, { stripExternal: true, allowStandardXmlns: true })
        updated = res.html
        strippedExternalCount += res.strippedExternalCount
        for (const lib of res.inlinedLibs) {
          if (!inlinedLibs.includes(lib)) inlinedLibs.push(lib)
        }
      } else {
        const strict = localizeLibScriptsStrict(original)
        const stripped = stripExternalCssImports(strict.html)
        updated = stripped.content
        strippedExternalCount += stripped.removedCount
      }
    } else {
      const stripped = stripExternalCssImports(original)
      updated = stripped.content
      strippedExternalCount += stripped.removedCount
    }

    const check = verifyZeroExternalAssets(updated, { allowStandardXmlns: true })
    if (!check.clean) {
      violations.push({ file, externalUrls: check.externalUrls, atImports: check.atImports })
    }
    if (opts?.signal?.aborted) break
    if (updated !== original) {
      const wrote = await writeAtomic(file, updated, opts?.signal)
      if (!wrote) break
    }
    processedFiles.push(file)
  }

  return {
    processedFiles,
    inlinedLibs,
    strippedExternalCount,
    verifiedZeroExternal: violations.length === 0,
    violations
  }
}
