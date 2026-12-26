import { createHash, randomBytes } from 'node:crypto'
import type { Stats } from 'node:fs'
import { lstat, mkdir, realpath, rename, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import type { PinDiagramResult } from '@nexgraph/contracts/graph-pages'
import { isWithin } from '../../platform/project-fs'
import { UserError } from '../../platform/user-error'
import {
  DIAGRAM_LIMITS,
  PINNED_NEX_INLINE_SCRIPT,
  PINNED_NEX_PAGE_CSP,
  PINNED_NEX_SCRIPT_HASH,
  buildPinnedDiagramCsp,
  compareDiagramWithGraph,
  countMermaidEdges,
  extractMermaidNodeIds,
  findDuplicateAttributes,
  formatMermaidErrorOneLine,
  parseStaticDiagram,
  scanLightDomSecurity,
  scriptSha256Token,
  validateCachedDiagramLayout,
  validateDiagramForAgent,
  validatePinnedDiagramFile
} from './diagram-validate'
import { PAGES_DIR, PINNED_NEX_PAGE_RE, localLibUrl } from './pages'

export {
  DIAGRAM_LIMITS,
  PINNED_NEX_INLINE_SCRIPT,
  PINNED_NEX_PAGE_CSP,
  PINNED_NEX_PAGE_RE,
  PINNED_NEX_SCRIPT_HASH,
  buildPinnedDiagramCsp,
  compareDiagramWithGraph,
  findDuplicateAttributes,
  formatMermaidErrorOneLine,
  parseStaticDiagram,
  scanLightDomSecurity,
  scriptSha256Token,
  validateCachedDiagramLayout,
  validateDiagramForAgent,
  validatePinnedDiagramFile
}

const MAX_TITLE_LENGTH = 200
const MAX_MERMAID_BYTES = 512 * 1024
const SAFE_PROJECT_ID_RE = /^[A-Za-z0-9._-]{1,128}$/

export interface PinNexDiagramInput {
  root: string
  projectId: string
  dataDir: string
  title: string
  mermaid: string
}

const escapeHtml = (value: string): string =>
  value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')

function assertValidProjectId(projectId: string): void {
  if (
    typeof projectId !== 'string' ||
    !SAFE_PROJECT_ID_RE.test(projectId) ||
    projectId === '.' ||
    projectId === '..'
  ) {
    throw new UserError('bad_param', 'Mã dự án không hợp lệ.')
  }
}

/** Thư mục dự phòng `<dataDir>/pages/<projectId>` khi `<root>/.nexgraph` chỉ đọc hoặc không an toàn. */
export function fallbackPagesDir(dataDir: string, projectId: string): string {
  assertValidProjectId(projectId)
  return join(dataDir, 'pages', projectId)
}

export function sanitizeDiagramTitle(rawTitle: string): string {
  if (typeof rawTitle !== 'string') {
    throw new UserError('bad_param', 'Tiêu đề sơ đồ không hợp lệ.')
  }
  const normalized = rawTitle.replace(/[\r\n\t]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (!normalized) return 'Sơ đồ Nex'
  return normalized.slice(0, MAX_TITLE_LENGTH)
}

/**
 * Tạo tên tệp an toàn khớp `PINNED_NEX_PAGE_RE`. Hậu tố hash tất định theo tiêu đề + nội dung:
 * ghim lại đúng sơ đồ cũ thì ghi đè chính nó, còn hai sơ đồ khác nhau trùng tiêu đề không đè nhau.
 */
export function nexDiagramFilename(title: string, content = ''): string {
  const cleanTitle = sanitizeDiagramTitle(title)
  const ascii = cleanTitle
    .replace(/[đĐ]/g, 'd')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/-+$/g, '')
  const hash = createHash('sha256').update(content ? `${cleanTitle}\n${content}` : cleanTitle, 'utf8').digest('hex').slice(0, 8)
  const filename = ascii ? `nex-${ascii}-${hash}.html` : `nex-diagram-${hash}.html`
  if (!PINNED_NEX_PAGE_RE.test(filename)) {
    throw new UserError('bad_param', 'Không tạo được tên tệp sơ đồ hợp lệ.')
  }
  return filename
}

/**
 * Làm sạch nguồn Mermaid trước khi HTML-escape vào `<pre class="mermaid">`:
 * loại bỏ `<script>`, `<iframe>`, `<template shadowrootmode>`, CSS `url()`/`@import`/`image-set()`,
 * thẻ HTML có thuộc tính trùng tên, thuộc tính `on*=`, `javascript:`, `http://`, `https://`.
 */
export function sanitizeMermaidSource(rawMermaid: string): string {
  if (typeof rawMermaid !== 'string') {
    throw new UserError('bad_param', 'Nội dung sơ đồ Mermaid không hợp lệ.')
  }
  if (rawMermaid.length > DIAGRAM_LIMITS.maxSourceLength || Buffer.byteLength(rawMermaid, 'utf8') > MAX_MERMAID_BYTES) {
    throw new UserError('bad_param', `Nội dung sơ đồ Mermaid vượt giới hạn ${DIAGRAM_LIMITS.maxSourceLength} ký tự.`)
  }
  if (countMermaidEdges(rawMermaid) > DIAGRAM_LIMITS.maxEdges) {
    throw new UserError('bad_param', `Số cạnh sơ đồ Mermaid vượt giới hạn ${DIAGRAM_LIMITS.maxEdges}.`)
  }

  let cleaned = rawMermaid
  let prev = ''
  // Lặp tới điểm bất động để chặn thẻ lồng nhau kiểu `<scr<script>ipt>` và Light-DOM/CSS ẩn.
  while (cleaned !== prev) {
    prev = cleaned
    cleaned = cleaned
      .replace(/<script\b[\s\S]*?(?:<\/script\s*>|$)/gi, '')
      .replace(/<iframe\b[\s\S]*?(?:<\/iframe\s*>|$)/gi, '')
      .replace(/<template\b[^>]*\bshadowroot(?:mode)?\b[^>]*>[\s\S]*?(?:<\/template\s*>|$)/gi, '')
      .replace(/<\/?(?:script|iframe)\b[^>]*>?/gi, '')
      .replace(/<template\b[^>]*\bshadowroot(?:mode)?\b[^>]*>?/gi, '')
      .replace(/<(?:script|iframe)\b/gi, '')
      .replace(/\bshadowrootmode\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*)/gi, '')
      .replace(/<([A-Za-z][A-Za-z0-9:-]*\b[^>]*)\bon[a-z][a-z0-9_-]*\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*)/gi, '<$1')
      .replace(/\bon(?:abort|afterprint|animation(?:end|iteration|start)|auxclick|before(?:input|print|toggle|unload)|blur|cancel|canplay(?:through)?|change|click|close|contextmenu|copy|cuechange|cut|dblclick|drag(?:end|enter|leave|over|start)?|drop|durationchange|emptied|ended|error|focus(?:in|out)?|formdata|fullscreenchange|gotpointercapture|hashchange|input|invalid|key(?:down|press|up)|load(?:eddata|edmetadata|end|start)?|lostpointercapture|message|mouse(?:down|enter|leave|move|out|over|up)|offline|online|pagehide|pageshow|paste|pause|play(?:ing)?|pointer(?:cancel|down|enter|leave|move|out|over|up)|popstate|progress|ratechange|reset|resize|scroll|search|seek(?:ed|ing)|select|stalled|storage|submit|suspend|timeupdate|toggle|touch(?:cancel|end|move|start)|transition(?:cancel|end|run|start)|unload|volumechange|waiting|wheel)\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]*)/gi, '')
      .replace(/(?:javascript|vbscript)\s*:/gi, '')
      .replace(/data\s*:\s*text\/html/gi, '')
      .replace(/\/\*[\s\S]*?\*\//g, '')
      .replace(/@import\b[^;\n]*;?/gi, '')
      .replace(/\burl\s*\([^)]*\)/gi, '')
      .replace(/(?:-webkit-)?image-set\s*\([^)]*\)/gi, '')
      .replace(/https?:\/\/[^\s"'<>`)]*/gi, '')
      .replace(/https?:\/\//gi, '')
      .replace(/<[A-Za-z][A-Za-z0-9:-]*\b(?:"[^"]*"|'[^']*'|[^>"'])*>/g, (tag) =>
        findDuplicateAttributes(tag).length > 0 ? '' : tag
      )
  }

  if (findDuplicateAttributes(cleaned).length > 0 || scanLightDomSecurity(cleaned).length > 0) {
    throw new UserError('bad_param', 'Nội dung sơ đồ Mermaid vi phạm chính sách Light-DOM hoặc thuộc tính trùng tên.')
  }

  const trimmed = cleaned.trim()
  if (!trimmed) {
    throw new UserError('bad_param', 'Nội dung sơ đồ Mermaid rỗng sau khi lọc bảo mật.')
  }
  return trimmed
}

/** Dựng HTML offline hoàn chỉnh dùng thư viện Mermaid cục bộ `/_libs/mermaid-11.min.js` và CSP chặt. */
export function buildPinnedDiagramHtml(title: string, sanitizedMermaid: string): string {
  const cleanTitle = sanitizeDiagramTitle(title)
  const escapedTitle = escapeHtml(cleanTitle)
  const escapedMermaid = escapeHtml(sanitizedMermaid)
  const allowedNodeIds = extractMermaidNodeIds(sanitizedMermaid)
    .filter((id) => !id.includes('..') && !id.includes('://') && id !== '__proto__' && id !== 'constructor' && id !== 'prototype')
  const escapedNodeIds = escapeHtml(JSON.stringify(allowedNodeIds))
  const mermaidLib = localLibUrl('mermaid-11.min.js')

  return `<!DOCTYPE html>
<html lang="vi">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${PINNED_NEX_PAGE_CSP}">
<title>${escapedTitle}</title>
<script src="${mermaidLib}"></script>
<style>
  :root {
    color-scheme: light dark;
    --bg: #f7f8fa;
    --surface: #ffffff;
    --border: #d8dee6;
    --text: #111827;
    --muted: #4b5563;
  }
  html.nx-dark {
    --bg: #0d1117;
    --surface: #111827;
    --border: #253042;
    --text: #e6edf3;
    --muted: #94a3b8;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 20px 24px 32px;
    background: var(--bg);
    color: var(--text);
    font-family: system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
  }
  .nx-diagram-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 12px;
    margin-bottom: 16px;
    padding-bottom: 10px;
    border-bottom: 1px solid var(--border);
  }
  .nx-diagram-header h1 {
    margin: 0;
    font-size: 16px;
    font-weight: 600;
  }
  .nx-diagram-badge {
    font-size: 11px;
    color: var(--muted);
    border: 1px solid var(--border);
    border-radius: 999px;
    padding: 2px 8px;
  }
  .nx-diagram-card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
    padding: 16px;
    overflow: auto;
  }
  pre.mermaid {
    margin: 0;
    display: flex;
    justify-content: center;
    background: transparent;
  }
</style>
</head>
<body>
  <header class="nx-diagram-header">
    <h1>${escapedTitle}</h1>
    <span class="nx-diagram-badge">Nex</span>
  </header>
  <main class="nx-diagram-card" data-node-ids="${escapedNodeIds}">
    <pre class="mermaid">${escapedMermaid}</pre>
  </main>
  <script>${PINNED_NEX_INLINE_SCRIPT}</script>
</body>
</html>
`
}

async function lstatOrNull(targetPath: string): Promise<Stats | null> {
  try {
    return await lstat(targetPath)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null
    throw error
  }
}

async function ensureContainedNonSymlinkDir(realBase: string, candidate: string): Promise<string | null> {
  try {
    if (!isWithin(realBase, candidate)) return null
    const existing = await lstatOrNull(candidate)
    if (existing) {
      if (existing.isSymbolicLink() || !existing.isDirectory()) return null
    } else {
      await mkdir(candidate, { recursive: true })
    }
    const after = await lstatOrNull(candidate)
    if (!after || after.isSymbolicLink() || !after.isDirectory()) return null
    const realCandidate = await realpath(candidate)
    return isWithin(realBase, realCandidate) ? realCandidate : null
  } catch {
    return null
  }
}

async function writeAtomicSafe(targetDir: string, filename: string, content: string): Promise<void> {
  const targetFile = join(targetDir, filename)
  const existing = await lstatOrNull(targetFile)
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new UserError('outside_project', `Đường dẫn đích không an toàn: ${filename}`)
  }
  const tmpFile = join(dirname(targetFile), `.${filename}.${randomBytes(6).toString('hex')}.tmp`)
  try {
    await writeFile(tmpFile, content, { encoding: 'utf8', flag: 'wx' })
    const recheck = await lstatOrNull(targetFile)
    if (recheck && (recheck.isSymbolicLink() || !recheck.isFile())) {
      throw new UserError('outside_project', `Đường dẫn đích không an toàn: ${filename}`)
    }
    await rename(tmpFile, targetFile)
  } catch (error) {
    await unlink(tmpFile).catch(() => {})
    throw error
  }
}

async function tryWritePrimary(root: string, filename: string, html: string): Promise<boolean> {
  try {
    const rootStat = await lstatOrNull(root)
    if (!rootStat || rootStat.isSymbolicLink() || !rootStat.isDirectory()) return false
    const realRoot = await realpath(root)
    const primaryDir = await ensureContainedNonSymlinkDir(realRoot, join(realRoot, PAGES_DIR))
    if (!primaryDir) return false
    await writeAtomicSafe(primaryDir, filename, html)
    return true
  } catch {
    return false
  }
}

/**
 * Ghim sơ đồ Mermaid do Nex tạo thành trang HTML offline trong `<root>/.nexgraph/<filename>`.
 * Nếu `<root>/.nexgraph` là symlink thoát ra ngoài hoặc không ghi được (chỉ đọc / EACCES / EROFS),
 * ghi an toàn vào `<dataDir>/pages/<projectId>/<filename>` với `fallbackDirUsed: true`.
 */
export async function pinNexDiagram(input: PinNexDiagramInput): Promise<PinDiagramResult> {
  assertValidProjectId(input.projectId)
  const title = sanitizeDiagramTitle(input.title)
  const sanitizedMermaid = sanitizeMermaidSource(input.mermaid)
  const filename = nexDiagramFilename(title, sanitizedMermaid)
  const html = buildPinnedDiagramHtml(title, sanitizedMermaid)

  if (await tryWritePrimary(input.root, filename, html)) {
    return { filename, title, fallbackDirUsed: false }
  }

  if (typeof input.dataDir !== 'string' || !input.dataDir.trim()) {
    throw new UserError('bad_param', 'Không có thư mục dữ liệu ứng dụng để lưu sơ đồ.')
  }
  await mkdir(input.dataDir, { recursive: true })
  const dataDirStat = await lstatOrNull(input.dataDir)
  if (!dataDirStat || dataDirStat.isSymbolicLink() || !dataDirStat.isDirectory()) {
    throw new UserError('outside_project', 'Thư mục dữ liệu ứng dụng không hợp lệ.')
  }
  const realDataDir = await realpath(input.dataDir)
  const pagesBase = await ensureContainedNonSymlinkDir(realDataDir, join(realDataDir, 'pages'))
  if (!pagesBase) {
    throw new UserError('outside_project', 'Không thể tạo thư mục pages an toàn.')
  }
  const fallbackDir = await ensureContainedNonSymlinkDir(pagesBase, join(pagesBase, input.projectId))
  if (!fallbackDir) {
    throw new UserError('outside_project', 'Không thể tạo thư mục trang dự phòng an toàn.')
  }
  await writeAtomicSafe(fallbackDir, filename, html)
  return { filename, title, fallbackDirUsed: true }
}
