// Copyright 2026 Safi Shamsi and the Graphify contributors (original HTML/CSS/JS template in graphify/exporters/html.py)
// Copyright 2026 Nguyễn Ngọc Tình, Nguyễn Hoàng Tùng, Võ Thành Đông (NexGraph modifications)
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at http://www.apache.org/licenses/LICENSE-2.0
//
// Notice of modification (Apache-2.0 §4(b)):
// The community page HTML/CSS/JS template (`renderCommunityPage`) in this file is adapted from
// Graphify (`graphify/exporters/html.py`, v0.9.120, Apache-2.0; see `engine/third_party/graphify/NOTICE`
// and `NOTICE`), modified by the NexGraph authors for local bundled libraries, strict CSP injection,
// safe `nxpage://` serving, and NexGraph UI/theming integration.

// NG-UI-1: tệp trang trong `<root>/.nexgraph/` + thư viện đóng gói + rebrand/CSP ở lớp phục vụ.
// Mọi hàm ở đây không phụ thuộc Electron để test được bằng Node; `protocol.ts` mới nối vào session.
import { createHash } from 'node:crypto'
import { lstat, readFile, readdir, realpath, stat } from 'node:fs/promises'
import { Worker } from 'node:worker_threads'
import { extname, join, sep } from 'node:path'
import { marked } from 'marked'
import type { GraphPagesStatus } from '@nexgraph/contracts/graph-pages'
import { COMMUNITY_PAGE_FILE } from '@nexgraph/contracts/graph-pages'
import {
  PINNED_NEX_INLINE_SCRIPT,
  PINNED_NEX_PAGE_CSP,
  buildPinnedDiagramCsp,
  validatePinnedDiagramFile
} from './diagram-validate'

export { COMMUNITY_PAGE_FILE }

/** File Graphify ghi ra `<root>/.nexgraph/` (ADR 0024). */
export const PAGES_DIR = '.nexgraph'
export const GRAPH_FILE = 'graph.html'
export const TREE_FILE = 'GRAPH_TREE.html'
const CALLFLOW_SUFFIX = '-callflow.html'
/** F3: con trỏ bộ trang hoàn chỉnh (thế hệ) + mốc cảnh báo bộ cũ. */
export const PAGES_MANIFEST = 'pages.json'
export const PAGES_STATE_DIR = '.pages'
export const PAGES_STALE_MARKER = '.pages.stale'
const GENERATION_NAME = /^[0-9a-f]{32}$/
const PAGE_FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,199}$/
/** Tên tệp sơ đồ Mermaid do trợ lý Nex ghim (được phép vượt qua giới hạn `pages.json` khi containment hợp lệ). */
export const PINNED_NEX_PAGE_RE = /^nex-[a-z0-9-]+\.html$/

/** Tiền tố đường dẫn cùng nguồn phục vụ thư viện JS đóng gói trên `nxpage://<projectId>/_libs/<file>`. */
export const LOCAL_LIBS_PREFIX = '_libs/'
export const localLibUrl = (file: string): string => `/${LOCAL_LIBS_PREFIX}${file}`

/** Bảng ánh xạ URL CDN mà Graphify sinh ra sang tệp cục bộ đóng gói trong `resources/graph-pages/`. */
// Đóng băng: cả lớp phục vụ trang lẫn bộ xuất offline (`export/offline-libs.ts`) đọc chung bảng này.
export const LIB_URLS: Readonly<Record<string, Readonly<Record<string, string>>>> = Object.freeze({
  'unpkg.com': Object.freeze({ '/vis-network@9.1.6/standalone/umd/vis-network.min.js': 'vis-network-9.1.6.min.js' }),
  'cdn.jsdelivr.net': Object.freeze({ '/npm/mermaid@11/dist/mermaid.min.js': 'mermaid-11.min.js' }),
  'd3js.org': Object.freeze({ '/d3.v7.min.js': 'd3.v7.min.js' })
})

const BUNDLED_LIB_FILES: ReadonlySet<string> = new Set(
  Object.values(LIB_URLS).flatMap((paths) => Object.values(paths))
)

/** sha384 của vis-network 9.1.6 — trùng chuỗi `integrity` trong graph.html; lệch là trang trắng. */
export const VIS_INTEGRITY = 'Ux6phic9PEHJ38YtrijhkzyJ8yQlH8i/+buBR8s3mAZOJrP1gwyvAcIYl3GWtpX1'

// graph.html chứa <script> inline và onchange=… nên buộc phải cho 'unsafe-inline'; mọi thư viện
// đều đóng gói sẵn và phục vụ cùng nguồn qua `nxpage://<projectId>/_libs/...`, không mở host CDN ngoài.
export const PAGE_CSP = [
  "default-src 'none'",
  "script-src 'self' 'unsafe-inline'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'"
].join('; ')

/** SEC-10: CSP chặt cho tệp `.svg` trên `nxpage://` — tắt hoàn toàn script/tương tác bên trong SVG. */
export const SVG_CSP = "sandbox; default-src 'none'; style-src 'unsafe-inline'"

/** P1-3: CSP chặt cho trang wiki Markdown — không chạy bất kỳ inline script hay JS nào. */
export const WIKI_CSP = [
  "default-src 'none'",
  "script-src 'none'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data:",
  "connect-src 'none'",
  "frame-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'"
].join('; ')

function decodeHtmlEntitiesForSchemeCheck(raw: string): string {
  return raw
    .replace(/&#x([0-9a-f]+);?/gi, (_, hex: string) => {
      const cp = Number.parseInt(hex, 16)
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&#(\d+);?/g, (_, dec: string) => {
      const cp = Number.parseInt(dec, 10)
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : ''
    })
    .replace(/&colon;/gi, ':')
    .replace(/&tab;/gi, '\t')
    .replace(/&newline;/gi, '\n')
}

function isSafeWikiUrl(rawUrl: string): boolean {
  const decoded = decodeHtmlEntitiesForSchemeCheck(rawUrl)
    .replace(/[\u0000-\u0020]+/g, '')
    .trim()
  if (!decoded) return false
  if (decoded.startsWith('#') || decoded.startsWith('/') || decoded.startsWith('./') || decoded.startsWith('../')) {
    return true
  }
  const colonIdx = decoded.indexOf(':')
  if (colonIdx < 0) return true
  const scheme = decoded.slice(0, colonIdx).toLowerCase()
  return scheme === 'http' || scheme === 'https' || scheme === 'mailto'
}

/** Khử các liên kết `javascript:` / `vbscript:` / `data:` (kể cả dạng mã hoá HTML entity) trong HTML wiki sinh từ Markdown. */
export function sanitizeWikiHtml(html: string): string {
  return html.replace(
    /\b(href|src)\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/gi,
    (full, attr: string, dq?: string, sq?: string, bare?: string) => {
      const val = dq ?? sq ?? bare ?? ''
      if (isSafeWikiUrl(val)) return full
      return `${attr}="#"`
    }
  )
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.md': 'text/markdown; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2'
}
/** Chỉ phục vụ tệp tĩnh của trang; không mở đường đọc tệp tuỳ ý trong .nexgraph. */
const SERVED_EXT = new Set(Object.keys(MIME).concat('.map'))

/** Phần trạng thái dò được từ đĩa; main bổ sung `partition`/`preload` khi trả cho renderer. */
export type GraphPagesFiles = Omit<GraphPagesStatus, 'partition' | 'preload'>

export const graphPagesDir = (root: string): string => join(root, PAGES_DIR)

const isInside = (base: string, target: string): boolean => {
  const prefix = base.endsWith(sep) ? base : base + sep
  return target === base || target.startsWith(prefix)
}

/**
 * Thư mục `.nexgraph` THẬT của dự án, neo từ gốc: realpath(root) → realpath(root/.nexgraph)
 * phải nằm trong gốc. `.nexgraph` là symlink trỏ ra ngoài gốc → null (không đọc gì cả).
 * Mọi đường đọc (dò trang, phục vụ trang, chỉ mục graph.json) dùng chung hàm này.
 */
export async function resolvePagesDir(root: string): Promise<string | null> {
  try {
    const realRoot = await realpath(root)
    const dir = await realpath(join(realRoot, PAGES_DIR))
    return isInside(realRoot, dir) ? dir : null
  } catch {
    return null
  }
}

const registeredFallbackDirs = new Map<string, string>()

/** Đăng ký thư mục dự phòng `<dataDir>/pages/<projectId>` cho protocol `nxpage://`. */
export function registerFallbackPagesDir(projectId: string, dir: string): void {
  registeredFallbackDirs.set(projectId, dir)
}

/** Huỷ đăng ký thư mục dự phòng khi gỡ dự án. */
export function unregisterFallbackPagesDir(projectId: string): void {
  registeredFallbackDirs.delete(projectId)
}

async function resolveFallbackPagesDir(fallbackDir?: string): Promise<string | null> {
  if (!fallbackDir) return null
  try {
    const st = await lstat(fallbackDir)
    if (st.isSymbolicLink() || !st.isDirectory()) return null
    return await realpath(fallbackDir)
  } catch {
    return null
  }
}

async function resolveContainedNonSymlinkFile(base: string, filename: string): Promise<string | null> {
  try {
    const candidate = join(base, filename)
    const st = await lstat(candidate)
    if (st.isSymbolicLink() || !st.isFile()) return null
    const realFile = await realpath(candidate)
    return isInside(base, realFile) && (await stat(realFile)).isFile() ? realFile : null
  } catch {
    return null
  }
}

async function scanPinnedNexDiagrams(realDir: string | null, out: Set<string>): Promise<void> {
  if (!realDir) return
  try {
    const entries = await readdir(realDir)
    for (const entry of entries) {
      if (!PINNED_NEX_PAGE_RE.test(entry)) continue
      const resolved = await resolveContainedNonSymlinkFile(realDir, entry)
      if (resolved) out.add(entry)
    }
  } catch { /* thư mục không đọc được */ }
}

/** Trang nào đã có trong .nexgraph (và thư mục dự phòng nếu có; chưa có → giao diện cũ, R-N3). */
export async function discoverGraphPages(root: string, fallbackDir?: string): Promise<GraphPagesFiles> {
  const dir = graphPagesDir(root)
  const nexSet = new Set<string>()
  const realFallbackDir = await resolveFallbackPagesDir(fallbackDir)
  await scanPinnedNexDiagrams(realFallbackDir, nexSet)

  let names: string[] = []
  let realDir: string | null = null
  try {
    realDir = await resolvePagesDir(root)
    if (!realDir) {
      const nexDiagrams = [...nexSet].sort()
      return {
        dir, graph: false, tree: false, callflow: null, wiki: [],
        ...(nexDiagrams.length > 0 ? { nexDiagrams } : {})
      }
    }
    await scanPinnedNexDiagrams(realDir, nexSet)
    names = await pageFamilyNames(realDir)
  } catch {
    const nexDiagrams = [...nexSet].sort()
    return {
      dir, graph: false, tree: false, callflow: null, wiki: [],
      ...(nexDiagrams.length > 0 ? { nexDiagrams } : {})
    }
  }
  const callflow = names.filter((name) => name.endsWith(CALLFLOW_SUFFIX)).sort()[0] ?? null
  const stale = await pagesAreStale(realDir)
  // W3.2 + P1-04: thư mục wiki `<tên>-wiki/` nằm trực tiếp ở cấp `.nexgraph/` (ngoài manifest
  // `pages.json` — khớp với `resolveGraphPage`). Quét `readdir(realDir)` độc lập với `names` để
  // tab Wiki không bị ẩn khi `pages.json` tồn tại; giữ nguyên toàn bộ kiểm containment/symlink.
  const wiki: string[] = []
  try {
    const topEntries = await readdir(realDir)
    for (const entry of topEntries.filter((n) => n.endsWith('-wiki') && n.length > '-wiki'.length).sort()) {
      try {
        const realSub: string = await realpath(join(realDir, entry))
        if (!isInside(realDir, realSub) || realSub === realDir) continue
        if (!(await stat(realSub)).isDirectory()) continue
        const candidates = (await readdir(realSub))
          .filter((f) => f.toLowerCase().endsWith('.md') || f.toLowerCase().endsWith('.html'))
          .sort()
        let added = 0
        for (const f of candidates) {
          if (added >= 200) break
          try {
            const realFile = await realpath(join(realSub, f))
            if (!isInside(realSub, realFile) || !(await stat(realFile)).isFile()) continue
            wiki.push(`${entry}/${f}`)
            added++
          } catch { /* tệp/symlink hỏng không chặn các bài wiki còn lại */ }
        }
      } catch { /* thư mục wiki hỏng không chặn các trang còn lại */ }
    }
    wiki.sort()
  } catch { /* không đọc được thư mục .nexgraph để quét wiki */ }
  const nexDiagrams = [...nexSet].sort()
  return {
    dir,
    graph: names.includes(GRAPH_FILE),
    tree: names.includes(TREE_FILE),
    callflow,
    wiki,
    ...(nexDiagrams.length > 0 ? { nexDiagrams } : {}),
    ...(stale ? { stale: true } : {})
  }
}

interface PagesFamily {
  /** Thư mục chứa bộ trang hiện hành (thế hệ trong manifest, hoặc chính `.nexgraph`). */
  base: string
  names: string[]
  /** Chỉ phục vụ tệp nằm trong bộ hợp lệ, kể cả khi bộ trống sau lỗi dựng trang. */
  restricted: boolean
}

/**
 * F3: đọc `pages.json` để lấy đúng một thế hệ trang hoàn chỉnh. Manifest thiếu/hỏng (dự án cũ)
 * thì dùng tệp cấp `<.nexgraph>/` như trước. Chỉ nhận đường dẫn thật nằm trong `.nexgraph`.
 */
async function readPagesFamily(realDir: string): Promise<PagesFamily> {
  try {
    const raw = JSON.parse(await readFile(join(realDir, PAGES_MANIFEST), 'utf8')) as {
      version?: unknown; generation?: unknown; files?: unknown
    }
    const files = raw.files
    if (raw.version !== 1 || typeof raw.generation !== 'string' || !GENERATION_NAME.test(raw.generation) ||
        !Array.isArray(files) || !files.every((name) => typeof name === 'string' && PAGE_FILE_NAME.test(name)) ||
        !['graph.json', 'graph.html', 'GRAPH_TREE.html'].every((name) => (files as string[]).includes(name)) ||
        (files as string[]).filter((name) => name.endsWith(CALLFLOW_SUFFIX)).length !== 1) {
      throw new Error('manifest không hợp lệ')
    }
    const generationDir = await realpath(join(realDir, PAGES_STATE_DIR, raw.generation))
    if (!isInside(realDir, generationDir) || generationDir === realDir) throw new Error('thế hệ ngoài .nexgraph')
    if (!(await stat(generationDir)).isDirectory()) throw new Error('thế hệ không phải thư mục')
    for (const name of files as string[]) {
      const file = await realpath(join(generationDir, name))
      if (!isInside(generationDir, file) || !(await stat(file)).isFile()) throw new Error('thế hệ thiếu tệp')
    }
    return { base: generationDir, names: [...(files as string[])], restricted: true }
  } catch {
    const names = await readdir(realDir)
    if (names.includes(PAGES_STALE_MARKER) &&
        (![GRAPH_FILE, TREE_FILE, 'graph.json'].every((name) => names.includes(name)) ||
         names.filter((name) => name.endsWith(CALLFLOW_SUFFIX)).length !== 1)) {
      return { base: realDir, names: [], restricted: true }
    }
    return { base: realDir, names, restricted: false }
  }
}

async function pageFamilyNames(realDir: string): Promise<string[]> {
  return (await readPagesFamily(realDir)).names
}

async function pagesAreStale(realDir: string): Promise<boolean> {
  try {
    if ((await stat(join(realDir, PAGES_STALE_MARKER))).isFile()) return true
  } catch { /* không có mốc */ }
  try {
    const raw = JSON.parse(await readFile(join(realDir, PAGES_MANIFEST), 'utf8')) as { stale?: unknown }
    return raw.stale === true
  } catch {
    return false
  }
}

/**
 * Đường dẫn thật của một tệp trong .nexgraph. `name` là một đoạn duy nhất, hoặc đúng hai đoạn
 * `<thư-mục>-wiki/<tệp>` cho trang wiki đã xuất (W3.2); thư mục phải neo trong gốc dự án và tệp
 * phải nằm trong thư mục đó (chặn cả symlink).
 */
export async function resolveGraphPage(root: string, name: string, fallbackDir?: string): Promise<string | null> {
  if (!name || name.includes('\\') || name.includes('\0') || name === '.' || name === '..') return null
  const segments = name.split('/')
  const isWikiPath =
    segments.length === 2 &&
    segments[0].endsWith('-wiki') &&
    segments[0].length > '-wiki'.length &&
    segments[0] !== '..' &&
    segments[1] !== '.' &&
    segments[1] !== '..'
  if (segments.length !== 1 && !isWikiPath) return null
  if (!SERVED_EXT.has(extname(name).toLowerCase())) return null

  const dir = await resolvePagesDir(root)
  // Sơ đồ Nex ghim (`nex-*.html`) được phép vượt qua `pages.json` `restricted: true` nhưng vẫn
  // bắt buộc không phải symlink và nằm trọn trong `.nexgraph` hoặc `fallbackDir`.
  if (PINNED_NEX_PAGE_RE.test(name)) {
    if (dir) {
      const fromPrimary = await resolveContainedNonSymlinkFile(dir, name)
      if (fromPrimary) return fromPrimary
    }
    const realFallback = await resolveFallbackPagesDir(fallbackDir)
    if (realFallback) {
      const fromFallback = await resolveContainedNonSymlinkFile(realFallback, name)
      if (fromFallback) return fromFallback
    }
    return null
  }

  if (!dir) return null
  // F3: tệp trang đơn đọc từ đúng thế hệ trong manifest để không trộn bộ A/B; wiki giữ cấp ngoài.
  let base = dir
  if (!isWikiPath) {
    const family = await readPagesFamily(dir)
    if (family.restricted && !family.names.includes(name)) return null
    base = family.base
  }
  try {
    if (isWikiPath) {
      const realSub = await realpath(join(base, segments[0]))
      if (!isInside(base, realSub) || realSub === base || !(await stat(realSub)).isDirectory()) return null
      const realFile = await realpath(join(realSub, segments[1]))
      return isInside(realSub, realFile) && (await stat(realFile)).isFile() ? realFile : null
    }
    const realFile = await realpath(join(base, ...segments))
    return isInside(base, realFile) && (await stat(realFile)).isFile() ? realFile : null
  } catch {
    return null
  }
}

const GRAPH_HTML_DATASET_MARKER = /const nodesDS = new vis\.DataSet\(RAW_NODES\.map\(\(n, i\) => \(\{[\s\S]*?x:\s*30 \* Math\.sqrt\(i\) \* Math\.cos\(i \* 2\.4\),\s*y:\s*30 \* Math\.sqrt\(i\) \* Math\.sin\(i \* 2\.4\),/
const GRAPH_HTML_NETWORK_MARKER = /physics:\s*\{\s*enabled:\s*true,\s*solver:\s*'forceAtlas2Based',\s*forceAtlas2Based:\s*\{[\s\S]*?\},\s*stabilization:\s*\{\s*iterations:\s*200,\s*fit:\s*true\s*\},?\s*\},/
const GRAPH_HTML_EDGES_SMOOTH_MARKER = /edges:\s*\{\s*smooth:\s*\{\s*type:\s*'continuous',\s*roundness:\s*0\.2\s*\},\s*selectionWidth:\s*3\s*\},?/

const LARGE_GRAPH_SEED_HELPER = `const __nxLarge = RAW_NODES.length > 500;
const __nxMed = RAW_NODES.length > 250 && !__nxLarge;
const __nxPos = (function () {
  if (!__nxLarge) return null;
  const groups = new Map();
  for (let i = 0; i < RAW_NODES.length; i++) {
    const cid = RAW_NODES[i].community == null ? 0 : RAW_NODES[i].community;
    let bucket = groups.get(cid);
    if (!bucket) { bucket = []; groups.set(cid, bucket); }
    bucket.push(i);
  }
  const entries = [...groups.entries()].sort((a, b) => b[1].length - a[1].length || a[0] - b[0]);
  const pos = new Array(RAW_NODES.length);
  const count = entries.length;
  const ringR = count <= 1 ? 0 : Math.max(460, 240 * Math.sqrt(count) + 320);
  entries.forEach((entry, gi) => {
    const members = entry[1];
    members.sort((a, b) => (RAW_NODES[b].degree || 0) - (RAW_NODES[a].degree || 0));
    const angle = count <= 1 ? 0 : (2 * Math.PI * gi) / count - Math.PI / 2;
    const cx = ringR * Math.cos(angle);
    const cy = ringR * Math.sin(angle);
    for (let k = 0; k < members.length; k++) {
      const r = k === 0 ? 0 : 28 * Math.sqrt(k);
      const a = k * 2.399963229728653;
      pos[members[k]] = { x: Math.round(cx + r * Math.cos(a)), y: Math.round(cy + r * Math.sin(a)) };
    }
  });
  return pos;
})();
`

/**
 * Tối ưu đồ thị vis-network cỡ lớn (>500 nút, vd 2.600+ nút của dự án lớn) ngay tại lớp phục vụ:
 * tránh 200 vòng forceAtlas2Based chặn luồng 30-60s khiến canvas #graph đen trống hoàn toàn
 * (cả với tệp graph.html đã xuất sẵn trên đĩa mà chưa cần lập chỉ mục lại).
 */
/**
 * Bổ sung CSS layout co giãn cho `graph.html` (tránh #graph canvas ép #sidebar bị cắt mép phải ở viewport hẹp
 * khi đổi theme hoặc đổi kích thước) và tôn trọng `prefers-reduced-motion` cho `network.focus`.
 */
export function enhanceServedGraphHtml(html: string): string {
  const responsiveCss =
    '<style id="nx-graph-responsive">' +
    'html,body{width:100%!important;max-width:100vw!important;overflow:hidden!important}' +
    '#graph{flex:1 1 0!important;min-width:0!important;min-height:0!important;height:100%!important;overflow:hidden!important}' +
    '#sidebar{width:clamp(210px,30%,280px)!important;flex:0 0 auto!important;max-width:40%!important}' +
    '</style>'
  let out = html.includes('id="nx-graph-responsive"')
    ? html
    : html.includes('</head>')
      ? html.replace('</head>', `${responsiveCss}</head>`)
      : `${responsiveCss}${html}`
  out = out.replace(
    /network\.focus\(([^,]+),\s*\{\s*scale:\s*([0-9.]+),\s*animation:\s*true\s*\}\)/g,
    'network.focus($1, { scale: $2, animation: !(window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches) })'
  )
  return out
}

/**
 * LIVE-P0-05: `callflow.html` đặt `<script src="/_libs/mermaid-11.min.js">` (3.57 MB) đồng bộ trong `<head>`,
 * chặn toàn bộ vẽ lần đầu (hiển thị màn hình đen trống khi tải dưới tải CPU cao). Chuyển thẻ script Mermaid
 * xuống ngay trước khối `<script>` dựng Mermaid ở cuối `<body>` để khung tài liệu, tiêu đề, thanh điều hướng
 * và bảng hiển thị ngay lập tức trong khi Mermaid khởi tạo nền.
 */
export function optimizeCallflowHtml(html: string): string {
  const mermaidScriptRe = /<script\b[^>]*\bsrc\s*=\s*["']\/_libs\/mermaid-11\.min\.js["'][^>]*>\s*<\/script>/i
  const match = mermaidScriptRe.exec(html)
  if (!match) return html
  const scriptTag = match[0]
  const headEnd = html.indexOf('</head>')
  if (headEnd < 0 || match.index > headEnd) return html
  const withoutHeadScript = html.slice(0, match.index) + html.slice(match.index + scriptTag.length)
  const bodyClose = withoutHeadScript.lastIndexOf('</body>')
  if (bodyClose < 0) return html
  const lastInlineScript = withoutHeadScript.lastIndexOf('<script>', bodyClose)
  const insertAt = lastInlineScript >= 0 ? lastInlineScript : bodyClose
  return `${withoutHeadScript.slice(0, insertAt)}${scriptTag}\n${withoutHeadScript.slice(insertAt)}`
}

export function optimizeLargeGraphHtml(html: string): string {
  if (!GRAPH_HTML_NETWORK_MARKER.test(html)) return html
  let out = html.replace('#graph { flex: 1; }', '#graph { flex: 1; min-width: 0; min-height: 0; height: 100%; }')
  if (GRAPH_HTML_DATASET_MARKER.test(out)) {
    out = out.replace(
      GRAPH_HTML_DATASET_MARKER,
      (match) =>
        `${LARGE_GRAPH_SEED_HELPER}${match
          .replace('x: 30 * Math.sqrt(i) * Math.cos(i * 2.4),', 'x: __nxPos ? __nxPos[i].x : 30 * Math.sqrt(i) * Math.cos(i * 2.4),')
          .replace('y: 30 * Math.sqrt(i) * Math.sin(i * 2.4),', 'y: __nxPos ? __nxPos[i].y : 30 * Math.sqrt(i) * Math.sin(i * 2.4),')}`
    )
    out = out.replace(
      GRAPH_HTML_NETWORK_MARKER,
      `physics: {
    enabled: !__nxLarge,
    solver: 'forceAtlas2Based',
    forceAtlas2Based: {
      gravitationalConstant: -60,
      centralGravity: 0.005,
      springLength: 120,
      springConstant: 0.08,
      damping: 0.4,
      avoidOverlap: 0.8,
    },
    stabilization: __nxLarge ? false : { iterations: __nxMed ? 50 : 160, updateInterval: 25, fit: true },
  },`
    )
    out = out.replace(
      GRAPH_HTML_EDGES_SMOOTH_MARKER,
      `edges: { smooth: __nxLarge ? false : { type: 'continuous', roundness: 0.2 }, selectionWidth: 3 },`
    )
    out = out.replace(
      "network.once('stabilizationIterationsDone', () => {",
      "if (__nxLarge) { requestAnimationFrame(() => { try { network.fit({ animation: false }); } catch (e) {} }); }\nnetwork.once('stabilizationIterationsDone', () => {"
    )
  }
  return out
}

const SEGMENT = /(<script\b[\s\S]*?<\/script>|<style\b[\s\S]*?<\/style>)/gi
/**
 * ADR 0025: đổi tên hiển thị ngay lúc phục vụ, không sửa tệp trong `.nexgraph/`.
 * Bỏ qua <script>/<style>: dữ liệu và mã trong đó có thể chứa "graphify" (id nút, tên cộng đồng).
 */
export function rebrandHtml(html: string): string {
  return html.split(SEGMENT).map((part) => {
    if (/^<(script|style)\b/i.test(part)) return part
    return part.replace(/graphify-out/gi, '.nexgraph').replace(/graphify/gi, 'NexGraph')
  }).join('')
}

const HTML_COMMENT_CLOSE = /--!?>/g
const RAW_TAG_START = /<(script|style)(?=[\s/>])/iy
const SCRIPT_CLOSE = /<\/script\s*>/gi
const STYLE_CLOSE = /<\/style\s*>/gi
const HEAD_TAG_OPEN = /<head(?:\s(?:[^>"']|"[^"]*"|'[^']*')*)?>/iy

/** Tìm vị trí ngay sau thẻ `<head>` THẬT (bỏ qua chú thích HTML `<!-- ... -->` và khối `<script>`/`<style>`). */
function findRealHeadTagEnd(html: string): number {
  let i = 0
  while (i < html.length) {
    const lt = html.indexOf('<', i)
    if (lt < 0) return -1
    if (html.startsWith('<!--', lt)) {
      if (html.startsWith('<!-->', lt)) { i = lt + 5; continue }
      if (html.startsWith('<!--->', lt)) { i = lt + 6; continue }
      HTML_COMMENT_CLOSE.lastIndex = lt + 4
      const close = HTML_COMMENT_CLOSE.exec(html)
      if (!close) return -1
      i = close.index + close[0].length
      continue
    }
    RAW_TAG_START.lastIndex = lt
    const raw = RAW_TAG_START.exec(html)
    if (raw) {
      const afterOpen = html.indexOf('>', lt + raw[0].length)
      if (afterOpen < 0) return -1
      const closeRe = raw[1].toLowerCase() === 'script' ? SCRIPT_CLOSE : STYLE_CLOSE
      closeRe.lastIndex = afterOpen + 1
      const endMatch = closeRe.exec(html)
      if (!endMatch) return -1
      i = endMatch.index + endMatch[0].length
      continue
    }
    HEAD_TAG_OPEN.lastIndex = lt
    const head = HEAD_TAG_OPEN.exec(html)
    if (head) return lt + head[0].length
    i = lt + 1
  }
  return -1
}

/**
 * M-01: chèn `<meta http-equiv="Content-Security-Policy">` ngay sau `<head>` THẬT (bỏ qua chú thích HTML
 * `<!-- <head> -->`) để bổ trợ cho header phản hồi HTTP `Content-Security-Policy` trên scheme `nxpage://`.
 */
export function injectCsp(html: string, csp: string = PAGE_CSP): string {
  const meta = `<meta http-equiv="Content-Security-Policy" content="${csp.replace(/"/g, '&quot;')}">`
  const end = findRealHeadTagEnd(html)
  return end >= 0 ? html.slice(0, end) + meta + html.slice(end) : meta + html
}

const HTML_TAG_OR_COMMENT = /<!--[\s\S]*?(?:--!?>|$)|<style\b[^>]*>[\s\S]*?<\/style>|(<script\b(?:[^>"']|"[^"]*"|'[^']*')*>)([\s\S]*?<\/script>)?|(<link\b(?:[^>"']|"[^"]*"|'[^']*')*>)/gi
const SRC_ATTR = /(\bsrc\s*=\s*)(["'])([^"']+)\2/gi
const HREF_ATTR = /(\bhref\s*=\s*)(["'])([^"']+)\2/gi

/** Đổi `<script src>` / `<link href>` trỏ về URL CDN đã đóng gói sang đường dẫn cục bộ cùng nguồn `/_libs/...`. */
export function rewriteLocalLibUrls(html: string): string {
  return html.replace(
    HTML_TAG_OR_COMMENT,
    (full, scriptOpen?: string, scriptRest?: string, linkTag?: string) => {
      if (scriptOpen) {
        const nextOpen = scriptOpen.replace(SRC_ATTR, (attr, prefix: string, quote: string, url: string) => {
          const lib = localLibFor(url)
          return lib ? `${prefix}${quote}${localLibUrl(lib)}${quote}` : attr
        })
        return nextOpen + (scriptRest ?? '')
      }
      if (linkTag) {
        return linkTag.replace(HREF_ATTR, (attr, prefix: string, quote: string, url: string) => {
          const lib = localLibFor(url)
          return lib ? `${prefix}${quote}${localLibUrl(lib)}${quote}` : attr
        })
      }
      return full
    }
  )
}

/** Tên tệp thư viện cục bộ cho một URL CDN Graphify sinh ra, null nếu ngoài allowlist. */
export function localLibFor(url: string): string | null {
  try {
    const u = new URL(url)
    const hostName = u.hostname.toLowerCase()
    const host = LIB_URLS[hostName]
    const exact = host?.[u.pathname]
    if (exact) return exact
    if ((hostName === 'cdn.jsdelivr.net' || hostName === 'unpkg.com') && /\/mermaid@(?:10|11)(?:\.[^/]+)?\/dist\/mermaid(?:\.esm)?\.min\.(?:m)?js$/i.test(u.pathname)) {
      return 'mermaid-11.min.js'
    }
    return null
  } catch {
    return null
  }
}

/** Lớp chặn cuối của partition: chỉ scheme nội bộ nxpage và devtools; chặn 100% mạng ngoài. */
export function isAllowedRequest(url: string): boolean {
  return url.startsWith('nxpage://') || url.startsWith('devtools://')
}

export interface PageServeOptions {
  /** projectId → thư mục gốc dự án; chỉ dự án đã mở trong app mới phục vụ được. */
  roots: Map<string, string>
  /** projectId → thư mục dự phòng `<dataDir>/pages/<projectId>` khi `.nexgraph/` chỉ đọc. */
  fallbackDirs?: Map<string, string>
  libsDir: string
}

const text = (body: string, status: number, headers: Record<string, string> = {}): Response =>
  new Response(body, { status, headers: { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store', ...headers } })

const fileResponse = async (file: string, headers: Record<string, string>): Promise<Response> => {
  const body = await readFile(file)
  return new Response(body, { status: 200, headers: { 'content-type': MIME[extname(file).toLowerCase()] ?? 'application/octet-stream', 'cache-control': 'no-store', ...headers } })
}

/** `nxpage://<projectId>/<tên tệp>` — một đoạn duy nhất, chỉ trong `<root>/.nexgraph/`. */
export async function handlePageRequest(url: string, opts: PageServeOptions): Promise<Response> {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return text('bad url', 400)
  }
  if (parsed.protocol !== 'nxpage:') return text('forbidden', 403)
  const root = opts.roots.get(parsed.hostname)
  if (!root) return text('unknown project', 403)
  let name: string
  try {
    name = decodeURIComponent(parsed.pathname.replace(/^\/+/, ''))
  } catch {
    return text('bad path', 400)
  }
  if (name.startsWith(LOCAL_LIBS_PREFIX)) {
    const libName = name.slice(LOCAL_LIBS_PREFIX.length)
    if (!libName || libName.includes('/') || libName.includes('\\') || libName.includes('..') || libName.includes('\0')) {
      return text('forbidden', 403)
    }
    if (!BUNDLED_LIB_FILES.has(libName)) return text('not found', 404)
    try {
      return await fileResponse(join(opts.libsDir, libName), {
        'access-control-allow-origin': '*',
        'cross-origin-resource-policy': 'same-origin',
        'timing-allow-origin': '*'
      })
    } catch {
      return text('library missing', 500)
    }
  }
  const nameSegments = name.split('/')
  const isWikiName = nameSegments.length === 2 && nameSegments[0].endsWith('-wiki') && nameSegments[0].length > '-wiki'.length
  if (!name || name.includes('\\') || (!isWikiName && name.includes('/')) || nameSegments.includes('..')) {
    return text('forbidden', 403)
  }
  // NG-ACT-2: trang cộng đồng sinh từ graph.json, không có tệp trên đĩa.
  if (name === COMMUNITY_PAGE_FILE) {
    const raw = parsed.searchParams.get('c')
    const community = raw !== null && /^\d{1,9}$/.test(raw) ? Number(raw) : null
    if (community === null) return text('bad community', 400)
    const graph = await readGraphJsonCommunity(root, community)
    if (!graph) return text('community not found', 404)
    const html = injectCsp(rebrandHtml(renderCommunityPage(graph)))
    return new Response(html, { status: 200, headers: { 'content-type': MIME['.html'], 'cache-control': 'no-store', 'content-security-policy': PAGE_CSP } })
  }
  const fallbackDir = opts.fallbackDirs?.get(parsed.hostname) ?? registeredFallbackDirs.get(parsed.hostname)
  const file = await resolveGraphPage(root, name, fallbackDir)
  if (!file) return text('not found', 404)
  const ext = extname(file).toLowerCase()
  if (ext === '.html') {
    const rawHtml = await readFile(file, 'utf8')
    if (PINNED_NEX_PAGE_RE.test(name)) {
      const compat = validatePinnedDiagramFile(rawHtml, { currentInlineScript: PINNED_NEX_INLINE_SCRIPT })
      if (!compat.compatible) {
        const reason = escapeHtml(compat.reason ?? 'Trang sơ đồ ghim cũ không tương thích với phiên bản hiện tại.')
        const noticeHtml =
          '<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8">' +
          `<meta http-equiv="Content-Security-Policy" content="${PINNED_NEX_PAGE_CSP.replace(/"/g, '&quot;')}">` +
          '<title>Sơ đồ không tương thích</title>' +
          '<style>body{font-family:system-ui,sans-serif;margin:2rem auto;max-width:44rem;padding:0 1rem;color:#e6edf3;background:#0d1117}' +
          '.box{border:1px solid #334155;border-radius:10px;padding:16px;background:#111827}</style></head>' +
          `<body><main class="box"><h1>Không thể mở trang sơ đồ đã ghim</h1><p>${reason}</p>` +
          '<p>Tệp gốc được giữ nguyên trên đĩa (không ghi đè tự động).</p></main></body></html>'
        return new Response(noticeHtml, {
          status: 200,
          headers: {
            'content-type': MIME['.html'],
            'cache-control': 'no-store',
            'content-security-policy': PINNED_NEX_PAGE_CSP,
            'x-nx-diagram-status': 'incompatible'
          }
        })
      }
      const csp = compat.scriptHash ? buildPinnedDiagramCsp(compat.scriptHash) : PINNED_NEX_PAGE_CSP
      const safeHtml = rewriteLocalLibUrls(rawHtml)
      return new Response(safeHtml, {
        status: 200,
        headers: {
          'content-type': MIME['.html'],
          'cache-control': 'no-store',
          'content-security-policy': csp,
          'x-nx-diagram-status': compat.legacy ? 'legacy-compatible' : 'ok'
        }
      })
    }
    let prepared = name === GRAPH_FILE ? enhanceServedGraphHtml(optimizeLargeGraphHtml(rawHtml)) : rawHtml
    prepared = rewriteLocalLibUrls(rebrandHtml(prepared))
    if (name.endsWith(CALLFLOW_SUFFIX)) {
      prepared = optimizeCallflowHtml(prepared)
    }
    const html = injectCsp(prepared)
    return new Response(html, { status: 200, headers: { 'content-type': MIME['.html'], 'cache-control': 'no-store', 'content-security-policy': PAGE_CSP } })
  }
  if (ext === '.md') {
    // Bài wiki của engine là Markdown thuần: dựng HTML ngay tại lớp phục vụ. Escape `<` + lọc scheme
    // nguy hiểm (`javascript:`, `vbscript:`, `data:`, kể cả mã hoá entity) + áp `WIKI_CSP` (`script-src 'none'`).
    const md = (await readFile(file, 'utf8')).replace(/</g, '&lt;')
    const body = sanitizeWikiHtml(String(await marked.parse(md, { async: false })))
    const title = file.split(/[\\/]/).at(-1)?.replace(/\.[^.]*$/, '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/"/g, '&quot;') ?? 'wiki'
    const doc =
      '<!DOCTYPE html>\n' +
      `<html lang="vi"><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${WIKI_CSP.replace(/"/g, '&quot;')}"><title>${title}</title>` +
      '<style>body{font-family:system-ui,sans-serif;margin:2rem auto;max-width:56rem;padding:0 1rem;line-height:1.6}' +
      'code{background:rgba(127,127,127,.18);padding:.1em .3em;border-radius:.3em}pre{overflow:auto}' +
      'table{border-collapse:collapse}td,th{border:1px solid rgba(127,127,127,.4);padding:.2em .5em}</style></head>' +
      `<body>${body}</body></html>`
    return new Response(doc, {
      status: 200,
      headers: { 'content-type': MIME['.html'], 'cache-control': 'no-store', 'content-security-policy': WIKI_CSP }
    })
  }
  if (ext === '.svg') {
    return fileResponse(file, { 'content-security-policy': SVG_CSP, 'x-content-type-options': 'nosniff' })
  }
  return fileResponse(file, { 'x-content-type-options': 'nosniff' })
}

/** Mọi request https/http của partition đều bị chặn: thư viện đã phục vụ cục bộ qua `nxpage://<pid>/_libs/`. */
export async function handleWebRequest(_url: string, _opts?: { libsDir: string }): Promise<Response> {
  return text('blocked by NexGraph offline policy', 403)
}

/** Test khói sau mỗi lần nâng Graphify: 3 URL phải còn đúng byte (SRI của vis-network). */
export function libIntegrity(bytes: Buffer): string {
  return createHash('sha384').update(bytes).digest('base64')
}

/** `source_location` của graph.json dạng "L5" / "L5-L9" / "src/a.ts:L5" → dòng đầu. */
export function lineFromSourceLocation(value: unknown): number | null {
  if (typeof value !== 'string') return null
  const match = value.match(/L(\d+)/) ?? value.match(/:(\d+)/)
  return match ? Number(match[1]) : null
}

export interface PageNodeLocation { file: string | null; line: number | null }

const INDEX_CACHE_MAX = 8
const indexCache = new Map<string, { mtimeMs: number; index: Map<string, PageNodeLocation> }>()

export function clearGraphJsonIndexCache(root?: string): void {
  if (!root) {
    indexCache.clear()
    return
  }
  const prefix = root.endsWith(sep) ? root : root + sep
  for (const key of indexCache.keys()) {
    if (key.startsWith(prefix)) indexCache.delete(key)
  }
}
/**
 * Chỉ mục id → tệp:dòng đọc từ `<root>/.nexgraph/graph.json`. `graph.html` không xuất
 * `source_location` (spike A3 §6) và id của Graphify khác id graph.db của NexGraph, nên đây là
 * nguồn tra cứu cho nút chọn từ trang. Đọc lười, cache theo mtime của tệp.
 */
export async function readGraphJsonIndex(root: string): Promise<Map<string, PageNodeLocation>> {
  // Cùng phép kiểm containment với phục vụ trang: không đọc graph.json ngoài `<root>/.nexgraph/`.
  const file = await resolveGraphPage(root, 'graph.json')
  if (!file) return new Map()
  try {
    const info = await stat(file)
    const cached = indexCache.get(file)
    if (cached && cached.mtimeMs === info.mtimeMs) return cached.index
    const data = JSON.parse(await readFile(file, 'utf8')) as { nodes?: unknown }
    const index = new Map<string, PageNodeLocation>()
    for (const raw of Array.isArray(data.nodes) ? data.nodes : []) {
      if (!raw || typeof raw !== 'object') continue
      const node = raw as { id?: unknown; source_file?: unknown; source_location?: unknown }
      if (typeof node.id !== 'string') continue
      index.set(node.id, {
        file: typeof node.source_file === 'string' ? node.source_file : null,
        line: lineFromSourceLocation(node.source_location)
      })
    }
    if (indexCache.size >= INDEX_CACHE_MAX && !indexCache.has(file)) {
      const oldest = indexCache.keys().next().value
      if (oldest !== undefined) indexCache.delete(oldest)
    }
    indexCache.set(file, { mtimeMs: info.mtimeMs, index })
    return index
  } catch {
    return new Map()
  }
}

// ---------------------------------------------------------------------------
// NG-ACT-2: trang cộng đồng — đọc/lọc `graph.json` ở main rồi sinh HTML cùng ngôn ngữ
// hình ảnh với `graph.html` (vis-network 9.1.6 đóng gói, palette, ô tìm, Node info).
// Trang chạy trong cùng scheme `nxpage://` nên dùng lại cầu nối chọn nút của #68.
// ---------------------------------------------------------------------------

export const COMMUNITY_NODE_LIMIT = 2_000
export const COMMUNITY_EDGE_LIMIT = 20_000
/** graph.json lớn hơn ngưỡng này không nạp (JSON.parse cả tệp sẽ tốn RAM của main). */
export const MAX_GRAPH_JSON_BYTES = 256 * 1024 * 1024

export interface CommunityGraphNode {
  id: string
  label: string
  file: string | null
  line: number | null
  fileType: string | null
  degree: number
  /** `community_name` của chính nút (có thể null). */
  name: string | null
}

export type CommunityEdgeConfidence = 'EXTRACTED' | 'INFERRED' | 'AMBIGUOUS'

export interface CommunityGraphEdge {
  from: string
  to: string
  relation: string | null
  confidence?: CommunityEdgeConfidence
}

export interface CommunityGraph {
  community: number
  name: string
  nodes: CommunityGraphNode[]
  edges: CommunityGraphEdge[]
  /** Tổng số thành viên trước khi cắt còn `COMMUNITY_NODE_LIMIT`. */
  total: number
  truncated: boolean
}

interface GraphJsonNode extends CommunityGraphNode { community: number | null; communityName: string | null }
interface GraphJsonGraph { mtimeMs: number; nodes: Map<string, GraphJsonNode>; links: [string, string, string | null, CommunityEdgeConfidence | null][] }

/**
 * Cache graph.json đã parse, theo thứ tự dùng gần nhất. Giữ tối đa `GRAPH_JSON_CACHE_LIMIT` dự án:
 * dự án lớn tốn hàng trăm MB trong main, đổi dự án nhiều lần trong một phiên không được giữ hết (N2-D2-json-size).
 */
export const GRAPH_JSON_CACHE_LIMIT = 2
const graphJsonCache = new Map<string, GraphJsonGraph>()
const remember = (file: string, graph: GraphJsonGraph): void => {
  graphJsonCache.delete(file)
  graphJsonCache.set(file, graph)
  while (graphJsonCache.size > GRAPH_JSON_CACHE_LIMIT) graphJsonCache.delete(graphJsonCache.keys().next().value as string)
}
/** Chỉ cho test: các tệp graph.json đang giữ trong cache, cũ nhất trước. */
export const cachedGraphJsonFiles = (): string[] => [...graphJsonCache.keys()]

/** Ngưỡng dùng worker cho graph.json lớn (W4.3, đóng N2-D2-json-size): parse + chuẩn hoá không chặn luồng chính. */
export const GRAPH_JSON_WORKER_THRESHOLD_BYTES = 4 * 1024 * 1024
const GRAPH_JSON_WORKER_TIMEOUT_MS = 30_000

/**
 * Chuẩn hoá graph.json thô thành dạng gọn để dựng trang cộng đồng (không giữ metadata ngoài).
 * Hàm tự chứa (mọi helper khai báo bên trong) để nhúng nguyên văn vào worker script —
 * xem buildGraphJsonInWorker. Mọi thay đổi chuẩn hoá phải sửa trong chính hàm này.
 */
function buildGraphJsonFromText(text: string, mtimeMs: number): GraphJsonGraph | null {
  const tidyText = (value: unknown, max = 512): string | null =>
    typeof value === 'string' && value.length > 0 && value.length <= max ? value : null
  const confidenceOf = (value: unknown): CommunityEdgeConfidence | null => {
    if (typeof value !== 'string') return null
    const upper = value.trim().toUpperCase()
    return upper === 'EXTRACTED' || upper === 'INFERRED' || upper === 'AMBIGUOUS' ? upper : null
  }
  const lineOf = (value: unknown): number | null => {
    if (typeof value !== 'string') return null
    const match = value.match(/L(\d+)/) ?? value.match(/:(\d+)/)
    return match ? Number(match[1]) : null
  }
  const communityOf = (value: unknown): number | null => {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 1_000_000) return value
    if (typeof value === 'string' && /^\d{1,7}$/.test(value)) return Number(value)
    return null
  }
  let data: { nodes?: unknown; links?: unknown; edges?: unknown }
  try {
    data = JSON.parse(text) as { nodes?: unknown; links?: unknown; edges?: unknown }
  } catch {
    return null
  }
  if (!data || typeof data !== 'object') return null
  const nodes = new Map<string, GraphJsonNode>()
  for (const raw of Array.isArray(data.nodes) ? data.nodes : []) {
    if (!raw || typeof raw !== 'object') continue
    const node = raw as Record<string, unknown>
    const id = tidyText(node.id)
    if (!id || nodes.has(id)) continue
    nodes.set(id, {
      id,
      label: tidyText(node.label, 2000) ?? id,
      file: tidyText(node.source_file, 1024),
      line: lineOf(node.source_location),
      fileType: tidyText(node.file_type, 64),
      degree: 0,
      name: tidyText(node.community_name, 2000),
      community: communityOf(node.community),
      communityName: tidyText(node.community_name, 2000)
    })
  }
  const links: [string, string, string | null, CommunityEdgeConfidence | null][] = []
  const rawLinks = Array.isArray(data.links) ? data.links : Array.isArray(data.edges) ? data.edges : []
  for (const raw of rawLinks) {
    if (!raw || typeof raw !== 'object') continue
    const link = raw as Record<string, unknown>
    const from = tidyText(link.source ?? link.from)
    const to = tidyText(link.target ?? link.to)
    if (!from || !to || from === to) continue
    const a = nodes.get(from)
    const b = nodes.get(to)
    if (!a || !b) continue
    a.degree++
    b.degree++
    links.push([from, to, tidyText(link.relation, 64), confidenceOf(link.confidence)])
  }
  return { mtimeMs, nodes, links }
}

function buildGraphJsonInWorker(text: string, mtimeMs: number): Promise<GraphJsonGraph | null> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (g: GraphJsonGraph | null): void => {
      if (settled) return
      settled = true
      resolve(g)
    }
    let worker: Worker
    try {
      // Nhúng thẳng mã nguồn của buildGraphJsonFromText (hàm tự chứa, do chính main sinh) vào worker script.
      const script = [
        "const { parentPort, workerData } = require('node:worker_threads');",
        `const buildGraphJsonFromText = ${buildGraphJsonFromText.toString()};`,
        'parentPort.postMessage(buildGraphJsonFromText(workerData.text, workerData.mtimeMs));'
      ].join('\n')
      worker = new Worker(script, {
        eval: true,
        workerData: { text, mtimeMs },
        resourceLimits: { maxOldGenerationSizeMb: 1024 }
      })
    } catch {
      finish(null)
      return
    }
    const timer = setTimeout(() => {
      void worker.terminate()
      finish(null)
    }, GRAPH_JSON_WORKER_TIMEOUT_MS)
    worker.once('message', (g: GraphJsonGraph | null) => {
      clearTimeout(timer)
      void worker.terminate()
      finish(g ?? null)
    })
    worker.once('error', () => {
      clearTimeout(timer)
      finish(null)
    })
  })
}

/** Đọc graph.json một lần, giữ dạng gọn (không giữ metadata của Graphify); cache theo mtime. */
async function loadGraphJson(root: string): Promise<GraphJsonGraph | null> {
  // Cùng containment với phục vụ trang và readGraphJsonIndex: graph.json (hoặc .nexgraph) là symlink
  // ra ngoài gốc dự án → không đọc, nếu không nội dung tệp ngoài sẽ được dựng thành trang cộng đồng.
  const file = await resolveGraphPage(root, 'graph.json')
  if (!file) return null
  try {
    const info = await stat(file)
    const cached = graphJsonCache.get(file)
    if (cached && cached.mtimeMs === info.mtimeMs) { remember(file, cached); return cached }
    if (info.size > MAX_GRAPH_JSON_BYTES) return null
    const text = await readFile(file, 'utf8')
    const graph = info.size > GRAPH_JSON_WORKER_THRESHOLD_BYTES
      ? await buildGraphJsonInWorker(text, info.mtimeMs)
      : buildGraphJsonFromText(text, info.mtimeMs)
    if (!graph) return null
    remember(file, graph)
    return graph
  } catch {
    return null
  }
}

/**
 * NG-ACT-2: thành viên của một cộng đồng + cạnh giữa chúng, tối đa `COMMUNITY_NODE_LIMIT`
 * nút (ưu tiên bậc cao). graph.json hỏng/không có, cộng đồng không tồn tại → null.
 */
export async function readGraphJsonCommunity(root: string, community: number): Promise<CommunityGraph | null> {
  if (!Number.isInteger(community) || community < 0) return null
  const graph = await loadGraphJson(root)
  if (!graph) return null
  const matched: GraphJsonNode[] = []
  let name = ''
  for (const node of graph.nodes.values()) {
    if (node.community !== community) continue
    matched.push(node)
    if (!name && node.communityName) name = node.communityName
  }
  if (!matched.length) return null
  matched.sort((a, b) => b.degree - a.degree || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
  const kept = matched.slice(0, COMMUNITY_NODE_LIMIT)
  const ids = new Set(kept.map((node) => node.id))
  const edges: CommunityGraphEdge[] = []
  for (const [from, to, relation, confidence] of graph.links) {
    if (!ids.has(from) || !ids.has(to)) continue
    edges.push(confidence ? { from, to, relation, confidence } : { from, to, relation })
    if (edges.length >= COMMUNITY_EDGE_LIMIT) break
  }
  return {
    community,
    name: name || `Community ${community}`,
    nodes: kept.map(({ id, label, file, line, fileType, degree, name: nodeName }) => ({ id, label, file, line, fileType, degree, name: nodeName })),
    edges,
    total: matched.length,
    truncated: matched.length > kept.length
  }
}

const TYPE_COLORS: Record<string, string> = { code: '#4E79A7', document: '#F28E2B', image: '#E15759', other: '#76B7B2' }
const typeColor = (type: string | null): string => TYPE_COLORS[type ?? ''] ?? TYPE_COLORS.other
const escapeHtml = (value: string): string =>
  value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;')
/** Nhúng JSON vào <script>: `<` thành \u003c để nhãn chứa </script> không phá trang. */
const jsonForScript = (value: unknown): string =>
  JSON.stringify(value).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029')

const typeLabel = (type: string): string =>
  type === 'code' ? 'Code' : type === 'document' ? 'Document' : type === 'image' ? 'Image' : 'Other'

/** HTML của trang cộng đồng; không phụ thuộc Electron để test bằng Node. */
export function renderCommunityPage(graph: CommunityGraph): string {
  const counts = new Map<string, number>()
  for (const node of graph.nodes) {
    const type = node.fileType ?? 'other'
    counts.set(type, (counts.get(type) ?? 0) + 1)
  }
  const legend = [...counts.entries()]
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1))
    .map(([type, count]) => ({ t: type, color: typeColor(type), label: typeLabel(type), count }))
  const rawNodes = graph.nodes.map((node) => {
    const color = typeColor(node.fileType)
    return {
      id: node.id,
      label: node.label,
      color: { background: color, border: color, highlight: { background: '#ffffff', border: color } },
      size: Math.round((8 + Math.sqrt(node.degree + 1) * 4) * 10) / 10,
      font: { size: 12, color: '#ffffff' },
      title: node.label,
      community: graph.community,
      community_name: node.name ?? graph.name,
      source_file: node.file ?? '',
      source_location: node.file && node.line ? `${node.file}:${node.line}` : null,
      file_type: node.fileType ?? '',
      degree: node.degree,
      t: node.fileType ?? 'other'
    }
  })
  const rawEdges = graph.edges.map((edge) => {
    // CH-05: giữ đúng `confidence` từ `graph.json`; chỉ suy mặc định khi tệp nguồn không khai báo.
    const confidence: CommunityEdgeConfidence = edge.confidence ?? (edge.relation ? 'EXTRACTED' : 'INFERRED')
    return {
      from: edge.from,
      to: edge.to,
      label: '',
      title: edge.relation ? `${edge.relation} (${confidence})` : confidence,
      dashes: confidence !== 'EXTRACTED',
      width: 1,
      color: { opacity: confidence === 'AMBIGUOUS' ? 0.25 : 0.35 },
      confidence
    }
  })
  const nodeCount = graph.nodes.length
  const edgeCount = graph.edges.length
  const stats = `${nodeCount} ${nodeCount === 1 ? 'node' : 'nodes'} &middot; ${edgeCount} ${edgeCount === 1 ? 'edge' : 'edges'}${graph.truncated ? ` &middot; top ${nodeCount} of ${graph.total}` : ''}`
  const title = `NexGraph — Community: ${graph.name}`

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<title>${escapeHtml(title)}</title>
<script src="${localLibUrl('vis-network-9.1.6.min.js')}"
        integrity="sha384-${VIS_INTEGRITY}" crossorigin="anonymous"></script>
<style>
  :root {
    --bg: #0f0f1a; --panel: #1a1a2e; --border: #2a2a4e; --input-border: #3a3a5e;
    --text: #e0e0e0; --text-2: #aaa; --text-3: #ccc; --muted: #555; --count: #666;
    --neighbor-border: #333; --node-label: #ffffff;
  }
  [data-theme="light"] {
    --bg: #ffffff; --panel: #f8f9fa; --border: #d9dee5; --input-border: #c3cad4;
    --text: #222222; --text-2: #666666; --text-3: #333333; --muted: #888888; --count: #777777;
    --neighbor-border: #ccc; --node-label: #222222;
  }
  * { box-sizing: border-box; margin: 0; padding: 0; }
  body { background: var(--bg); color: var(--text); font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; display: flex; height: 100vh; overflow: hidden; }
  #graph { flex: 1; min-width: 0; min-height: 0; height: 100%; }
  #sidebar { width: 280px; background: var(--panel); border-left: 1px solid var(--border); display: flex; flex-direction: column; overflow: hidden; }
  #community-head { padding: 12px 14px; border-bottom: 1px solid var(--border); }
  #community-name { font-size: 13px; color: var(--text); line-height: 1.4; }
  #community-meta { font-size: 11px; color: var(--muted); margin-top: 4px; }
  #search-wrap { padding: 12px; border-bottom: 1px solid var(--border); }
  #search { width: 100%; background: var(--bg); border: 1px solid var(--input-border); color: var(--text); padding: 7px 10px; border-radius: 6px; font-size: 13px; outline: none; }
  #search:focus { border-color: #4E79A7; }
  #search-results { max-height: 140px; overflow-y: auto; padding: 4px 12px; border-bottom: 1px solid var(--border); display: none; }
  .search-item { padding: 4px 6px; cursor: pointer; border-radius: 4px; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .search-item:hover { background: var(--border); }
  #info-panel { padding: 14px; border-bottom: 1px solid var(--border); min-height: 140px; }
  #info-panel h3 { font-size: 13px; color: var(--text-2); margin-bottom: 8px; text-transform: uppercase; letter-spacing: 0.05em; }
  #info-content { font-size: 13px; color: var(--text-3); line-height: 1.6; }
  #info-content .field { margin-bottom: 5px; }
  #info-content .field b { color: var(--text); }
  #info-content .empty { color: var(--muted); font-style: italic; }
  .neighbor-link { display: block; padding: 2px 6px; margin: 2px 0; border-radius: 3px; cursor: pointer; font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; border-left: 3px solid var(--neighbor-border); }
  .neighbor-link:hover { background: var(--border); }
  #neighbors-list { max-height: 160px; overflow-y: auto; margin-top: 4px; }
  #legend-wrap { flex: 1; overflow-y: auto; padding: 12px; }
  #legend-wrap h3 { font-size: 13px; color: var(--text-2); margin-bottom: 10px; text-transform: uppercase; letter-spacing: 0.05em; }
  .legend-item { display: flex; align-items: center; gap: 8px; padding: 4px 0; cursor: pointer; border-radius: 4px; font-size: 12px; }
  .legend-item:hover { background: var(--border); padding-left: 4px; }
  .legend-item.dimmed { opacity: 0.35; }
  .legend-dot { width: 12px; height: 12px; border-radius: 50%; flex-shrink: 0; }
  .legend-label { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .legend-count { color: var(--count); font-size: 11px; }
  #stats { padding: 10px 14px; border-top: 1px solid var(--border); font-size: 11px; color: var(--muted); }
  #theme-wrap { display: flex; gap: 4px; padding: 8px 12px; border-bottom: 1px solid var(--border); }
  #theme-wrap button { flex: 1; background: var(--bg); color: var(--text-2); border: 1px solid var(--input-border); border-radius: 4px; padding: 3px 0; font-size: 11px; cursor: pointer; }
  #theme-wrap button:hover { color: var(--text); }
  #theme-wrap button[aria-pressed="true"] { background: #4E79A7; border-color: #4E79A7; color: #fff; }
</style>
<script id="nx-theme-init">
(function () {
  var pref = null;
  try { pref = localStorage.getItem('graphify-theme'); } catch (e) {}
  var t = pref === 'light' ? 'light'
    : pref === 'system' && window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches ? 'light'
    : 'dark';
  document.documentElement.setAttribute('data-theme', t);
})();
</script>
</head>
<body>
<div id="graph"></div>
<div id="sidebar">
  <div id="community-head">
    <div id="community-name">Community: <b>${escapeHtml(graph.name)}</b></div>
    <div id="community-meta">${graph.total} ${graph.total === 1 ? 'member' : 'members'}${graph.truncated ? ` · showing ${graph.nodes.length} by degree` : ''}</div>
  </div>
  <div id="theme-wrap" role="group" aria-label="Theme">
    <button type="button" data-theme-choice="light">Light</button>
    <button type="button" data-theme-choice="dark">Dark</button>
    <button type="button" data-theme-choice="system">System</button>
  </div>
  <div id="search-wrap">
    <input id="search" type="text" placeholder="Search nodes..." autocomplete="off">
    <div id="search-results"></div>
  </div>
  <div id="info-panel">
    <h3>Node Info</h3>
    <div id="info-content"><span class="empty">Click a node to inspect it</span></div>
  </div>
  <div id="legend-wrap">
    <h3>Types</h3>
    <div id="legend"></div>
  </div>
  <div id="stats">${stats}</div>
</div>
<script>
const RAW_NODES = ${jsonForScript(rawNodes)};
const RAW_EDGES = ${jsonForScript(rawEdges)};
const LEGEND = ${jsonForScript(legend)};
window.__nxCommunityStats = { community: ${graph.community}, nodes: RAW_NODES.length, edges: RAW_EDGES.length, total: ${graph.total}, truncated: ${graph.truncated ? 'true' : 'false'} };

function esc(s) {
  return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;');
}

const nodesDS = new vis.DataSet(RAW_NODES.map(function (n, i) {
  return { id: n.id, label: n.label, color: n.color, size: n.size, font: n.font, title: n.title,
    x: 30 * Math.sqrt(i) * Math.cos(i * 2.4), y: 30 * Math.sqrt(i) * Math.sin(i * 2.4),
    community: n.community, community_name: n.community_name, source_file: n.source_file,
    source_location: n.source_location, file_type: n.file_type, degree: n.degree, t: n.t };
}));

const edgesDS = new vis.DataSet(RAW_EDGES.map(function (e, i) {
  return { id: i, from: e.from, to: e.to, label: e.label, title: e.title, dashes: e.dashes,
    width: e.width, color: e.color, arrows: { to: { enabled: true, scaleFactor: 0.5 } } };
}));

const __nxLarge = RAW_NODES.length > 500;
const __nxMed = RAW_NODES.length > 250 && !__nxLarge;
const container = document.getElementById('graph');
const network = new vis.Network(container, { nodes: nodesDS, edges: edgesDS }, {
  physics: {
    enabled: !__nxLarge,
    solver: 'forceAtlas2Based',
    forceAtlas2Based: {
      gravitationalConstant: -60,
      centralGravity: 0.005,
      springLength: 120,
      springConstant: 0.08,
      damping: 0.4,
      avoidOverlap: 0.8
    },
    stabilization: __nxLarge ? false : { iterations: __nxMed ? 50 : 160, updateInterval: 25, fit: true }
  },
  interaction: { hover: true, tooltipDelay: 100, hideEdgesOnDrag: true, navigationButtons: false, keyboard: false },
  nodes: { shape: 'dot', borderWidth: 1.5 },
  edges: { smooth: __nxLarge ? false : { type: 'continuous', roundness: 0.2 }, selectionWidth: 3 }
});
if (__nxLarge) {
  requestAnimationFrame(function () {
    try { network.fit({ animation: false }); } catch (e) {}
    window.__nxReady = true;
  });
}

const THEME_KEY = 'graphify-theme';
const themeMQ = window.matchMedia ? window.matchMedia('(prefers-color-scheme: light)') : null;
let themeLabelColor = '#ffffff';
function themePref() {
  let p = null;
  try { p = localStorage.getItem(THEME_KEY); } catch (e) {}
  return (p === 'light' || p === 'dark' || p === 'system') ? p : null;
}
function applyTheme(pref) {
  const t = pref === 'light' ? 'light' : (pref === 'system' && themeMQ && themeMQ.matches) ? 'light' : 'dark';
  const root = document.documentElement;
  if (!root) return;
  root.setAttribute('data-theme', t);
  document.querySelectorAll('[data-theme-choice]').forEach(function (b) {
    b.setAttribute('aria-pressed', String(b.dataset.themeChoice === (pref || 'dark')));
  });
  const labelColor = getComputedStyle(root).getPropertyValue('--node-label').trim();
  if (labelColor && labelColor !== themeLabelColor) {
    themeLabelColor = labelColor;
    nodesDS.update(nodesDS.get().map(function (n) { return { id: n.id, font: Object.assign({}, n.font, { color: labelColor }) }; }));
  }
}
document.querySelectorAll('[data-theme-choice]').forEach(function (b) {
  b.addEventListener('click', function () {
    const pref = b.dataset.themeChoice;
    try { localStorage.setItem(THEME_KEY, pref); } catch (e) {}
    applyTheme(pref);
  });
});
if (themeMQ) {
  const onSchemeChange = function () { if (themePref() === 'system') applyTheme('system'); };
  if (themeMQ.addEventListener) themeMQ.addEventListener('change', onSchemeChange);
  else if (themeMQ.addListener) themeMQ.addListener(onSchemeChange);
}
applyTheme(themePref());

network.once('stabilizationIterationsDone', function () {
  network.setOptions({ physics: { enabled: false } });
  window.__nxReady = true;
});
setTimeout(function () { window.__nxReady = true; }, 3000);

function showInfo(nodeId) {
  const n = nodesDS.get(nodeId);
  if (!n) return;
  const neighborIds = network.getConnectedNodes(nodeId);
  const neighborItems = neighborIds.map(function (nid) {
    const nb = nodesDS.get(nid);
    const color = (nb && nb.color) ? nb.color.background : '#555';
    return '<span class="neighbor-link" style="border-left-color:' + esc(color) + '" data-nid="' + esc(nid) + '">' + esc(nb ? nb.label : nid) + '</span>';
  }).join('');
  let html = '<div class="field"><b>' + esc(n.label) + '</b></div>';
  html += '<div class="field">Type: ' + esc(n.file_type || 'unknown') + '</div>';
  html += '<div class="field">Community: ' + esc(n.community_name || '') + '</div>';
  if (n.source_file) html += '<div class="field">Source: ' + esc(n.source_file) + '</div>';
  html += '<div class="field">Degree: ' + n.degree + '</div>';
  if (neighborIds.length) {
    html += '<div class="field" style="margin-top:8px;color:var(--text-2);font-size:11px">Neighbors (' + neighborIds.length + ')</div><div id="neighbors-list">' + neighborItems + '</div>';
  }
  document.getElementById('info-content').innerHTML = html;
}

function focusNode(nodeId) {
  const reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
  network.focus(nodeId, { scale: 1.4, animation: !reduceMotion });
  network.selectNodes([nodeId]);
  showInfo(nodeId);
}

network.on('click', function (params) {
  if (params && params.nodes && params.nodes.length > 0) {
    showInfo(params.nodes[0]);
  }
});

document.addEventListener('click', function (e) {
  const el = e.target.closest('.neighbor-link');
  if (el && el.dataset.nid !== undefined) focusNode(el.dataset.nid);
});

const searchInput = document.getElementById('search');
const searchResults = document.getElementById('search-results');
searchInput.addEventListener('input', function () {
  const q = searchInput.value.toLowerCase().trim();
  searchResults.innerHTML = '';
  if (!q) { searchResults.style.display = 'none'; return; }
  const matches = nodesDS.get().filter(function (n) { return String(n.label).toLowerCase().indexOf(q) !== -1; }).slice(0, 20);
  if (!matches.length) { searchResults.style.display = 'none'; return; }
  searchResults.style.display = 'block';
  matches.forEach(function (n) {
    const el = document.createElement('div');
    el.className = 'search-item';
    el.textContent = n.label;
    el.onclick = function () {
      const reduceMotion = !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
      network.focus(n.id, { scale: 1.5, animation: !reduceMotion });
      network.selectNodes([n.id]);
      showInfo(n.id);
      searchResults.style.display = 'none';
      searchInput.value = '';
    };
    searchResults.appendChild(el);
  });
});
document.addEventListener('click', function (e) {
  if (!searchResults.contains(e.target) && e.target !== searchInput) searchResults.style.display = 'none';
});

const hiddenTypes = new Set();
const legendEl = document.getElementById('legend');
LEGEND.forEach(function (c) {
  const item = document.createElement('div');
  item.className = 'legend-item';
  const cb = document.createElement('input');
  cb.type = 'checkbox';
  cb.className = 'legend-cb';
  cb.checked = true;
  cb.addEventListener('change', function () {
    if (cb.checked) hiddenTypes.delete(c.t); else hiddenTypes.add(c.t);
    item.classList.toggle('dimmed', !cb.checked);
    nodesDS.update(RAW_NODES.filter(function (n) { return n.t === c.t; }).map(function (n) { return { id: n.id, hidden: !cb.checked }; }));
  });
  item.innerHTML = '<div class="legend-dot" style="background:' + c.color + '"></div><span class="legend-label">' + esc(c.label) + '</span><span class="legend-count">' + c.count + '</span>';
  item.prepend(cb);
  item.onclick = function (e) {
    if (e.target === cb) return;
    cb.checked = !cb.checked;
    cb.dispatchEvent(new Event('change'));
  };
  legendEl.appendChild(item);
});
</script>
</body>
</html>`
}

