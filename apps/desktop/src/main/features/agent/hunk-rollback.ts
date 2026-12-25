import { createHash } from 'node:crypto'
import { lstatSync } from 'node:fs'
import type {
  AgentMode,
  HunkRollbackConflict,
  HunkRollbackConflictReason,
  HunkRollbackPreview,
  HunkRollbackPreviewItem,
  HunkRollbackResult
} from '@nexgraph/contracts/agent-types'
import type { FileRevision } from '@nexgraph/contracts/api'
import {
  deleteProjectFile,
  FsError,
  isProtectedRel,
  readProjectFile,
  readProjectFileBytes,
  resolveInside,
  writeProjectFile
} from '../../platform/project-fs'
import { sha256Digest, toProjectRelative } from './approval'
import { assertCodeRollbackAllowed, type CheckpointFileDetail, type CheckpointStore } from './checkpoints'

export type DetectedEol = 'CRLF' | 'LF' | 'MIXED'

export interface LineCacheEntry {
  lines: string[]
  hashes: number[]
  endsWithNewline: boolean
  indexByHash: Map<number, number[]>
}

export interface InternalHunkRecord {
  item: HunkRollbackPreviewItem
  checkpoint: CheckpointFileDetail
  contextBefore: string[]
  oldLines: string[]
  newLines: string[]
  contextAfter: string[]
}

export interface HunkRequiredGroupInput {
  group_id: string
  hunk_ids: string[]
  reason: string
}

export interface HunkRollbackOptions {
  sessionId?: string
  hunkIds?: string[]
  requiredGroups?: HunkRequiredGroupInput[]
  /** Hook cho test hoặc kiểm soát ghi: có thể chặn một đường dẫn để thử lỗi ghi giữa chừng. */
  writeHooks?: {
    beforeWrite?: (relPath: string) => void | Promise<void>
    writeProjectFileImpl?: typeof writeProjectFile
    deleteProjectFileImpl?: typeof deleteProjectFile
  }
}

type DiskRawSnapshot = {
  exists: boolean
  bytes: Buffer | null
  textLF: string
  eol: DetectedEol
  hasBom: boolean
  sha256: string | null
  version: string | null
  errorReason?: HunkRollbackConflictReason
  errorDetail?: string
}

function fnv1a32(line: string): number {
  let hash = 0x811c9dc5
  for (let i = 0; i < line.length; i++) {
    hash ^= line.charCodeAt(i)
    hash = Math.imul(hash, 0x01000193) >>> 0
  }
  return hash
}

function splitLinesLF(textLF: string): { lines: string[]; endsWithNewline: boolean } {
  if (textLF.length === 0) return { lines: [], endsWithNewline: false }
  const endsWithNewline = textLF.endsWith('\n')
  const trimmed = endsWithNewline ? textLF.slice(0, -1) : textLF
  return {
    lines: trimmed.length === 0 && endsWithNewline ? [''] : trimmed.split('\n'),
    endsWithNewline
  }
}

function joinLinesLF(lines: readonly string[], endsWithNewline: boolean): string {
  if (lines.length === 0) return ''
  return lines.join('\n') + (endsWithNewline ? '\n' : '')
}

/** Cache dòng đã chuẩn hoá + bảng băm FNV-1a để khớp patch nhanh trên tệp lớn (`zed@2664a0aa1e`). */
export function buildLineCache(text: string): LineCacheEntry {
  const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const { lines, endsWithNewline } = splitLinesLF(normalized)
  const hashes = new Array<number>(lines.length)
  const indexByHash = new Map<number, number[]>()
  for (let i = 0; i < lines.length; i++) {
    const h = fnv1a32(lines[i])
    hashes[i] = h
    const list = indexByHash.get(h)
    if (list) list.push(i)
    else indexByHash.set(h, [i])
  }
  return { lines, hashes, endsWithNewline, indexByHash }
}

export function detectBytesEolAndBom(bytes: Buffer): { eol: DetectedEol; hasBom: boolean; textLF: string } {
  const hasBom = bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf
  const rawText = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
  const body = rawText.charCodeAt(0) === 0xfeff ? rawText.slice(1) : rawText
  let crlfCount = 0
  let lfOnlyCount = 0
  for (let i = 0; i < body.length; i++) {
    if (body[i] === '\r' && body[i + 1] === '\n') {
      crlfCount++
      i++
    } else if (body[i] === '\n') {
      lfOnlyCount++
    }
  }
  const eol: DetectedEol = crlfCount > 0 && lfOnlyCount > 0
    ? 'MIXED'
    : crlfCount > 0
      ? 'CRLF'
      : 'LF'
  return {
    eol,
    hasBom,
    textLF: body.replace(/\r\n/g, '\n')
  }
}

function eolLabelFromMeta(eol: '\n' | '\r\n'): DetectedEol {
  return eol === '\r\n' ? 'CRLF' : 'LF'
}

type DiffOp =
  | { kind: 'eq'; aIdx: number; bIdx: number }
  | { kind: 'del'; aIdx: number }
  | { kind: 'ins'; bIdx: number }

/** Tính diff theo dòng dựa trên `LineCache`, cắt tiền tố/hậu tố chung trước khi chạy LCS/Myers. */
function computeLineOps(a: LineCacheEntry, b: LineCacheEntry): DiffOp[] {
  const aLen = a.lines.length
  const bLen = b.lines.length
  let prefix = 0
  while (prefix < aLen && prefix < bLen && a.hashes[prefix] === b.hashes[prefix] && a.lines[prefix] === b.lines[prefix]) {
    prefix++
  }
  let suffix = 0
  while (
    suffix < aLen - prefix &&
    suffix < bLen - prefix &&
    a.hashes[aLen - 1 - suffix] === b.hashes[bLen - 1 - suffix] &&
    a.lines[aLen - 1 - suffix] === b.lines[bLen - 1 - suffix]
  ) {
    suffix++
  }

  const ops: DiffOp[] = []
  for (let i = 0; i < prefix; i++) ops.push({ kind: 'eq', aIdx: i, bIdx: i })

  const midA = aLen - prefix - suffix
  const midB = bLen - prefix - suffix
  if (midA > 0 || midB > 0) {
    if (midA * midB <= 400_000) {
      // DP LCS trên lát giữa (nhanh và tất định)
      const cols = midB + 1
      const dp = new Int32Array((midA + 1) * cols)
      for (let i = midA - 1; i >= 0; i--) {
        const ai = prefix + i
        for (let j = midB - 1; j >= 0; j--) {
          const bj = prefix + j
          if (a.hashes[ai] === b.hashes[bj] && a.lines[ai] === b.lines[bj]) {
            dp[i * cols + j] = dp[(i + 1) * cols + (j + 1)] + 1
          } else {
            const down = dp[(i + 1) * cols + j]
            const right = dp[i * cols + (j + 1)]
            dp[i * cols + j] = down >= right ? down : right
          }
        }
      }
      let i = 0
      let j = 0
      while (i < midA && j < midB) {
        const ai = prefix + i
        const bj = prefix + j
        if (a.hashes[ai] === b.hashes[bj] && a.lines[ai] === b.lines[bj]) {
          ops.push({ kind: 'eq', aIdx: ai, bIdx: bj })
          i++
          j++
        } else if (dp[(i + 1) * cols + j] >= dp[i * cols + (j + 1)]) {
          ops.push({ kind: 'del', aIdx: ai })
          i++
        } else {
          ops.push({ kind: 'ins', bIdx: bj })
          j++
        }
      }
      while (i < midA) ops.push({ kind: 'del', aIdx: prefix + i++ })
      while (j < midB) ops.push({ kind: 'ins', bIdx: prefix + j++ })
    } else {
      // Fallback an toàn cho tệp quá lớn tránh tốn RAM: coi cả vùng giữa là 1 khối đổi
      for (let i = 0; i < midA; i++) ops.push({ kind: 'del', aIdx: prefix + i })
      for (let j = 0; j < midB; j++) ops.push({ kind: 'ins', bIdx: prefix + j })
    }
  }

  for (let s = 0; s < suffix; s++) {
    ops.push({ kind: 'eq', aIdx: aLen - suffix + s, bIdx: bLen - suffix + s })
  }
  return ops
}

type RawEditChunk = {
  aStart: number
  aCount: number
  bStart: number
  bCount: number
  contextBefore: string[]
  oldLines: string[]
  newLines: string[]
  contextAfter: string[]
}

function groupDiffHunks(a: LineCacheEntry, b: LineCacheEntry, contextLines = 2): RawEditChunk[] {
  const ops = computeLineOps(a, b)
  const editIndices: number[] = []
  for (let i = 0; i < ops.length; i++) {
    if (ops[i].kind !== 'eq') editIndices.push(i)
  }
  if (editIndices.length === 0) return []

  const groups: Array<{ startOp: number; endOp: number }> = []
  let curStart = editIndices[0]
  let curEnd = editIndices[0]
  for (let k = 1; k < editIndices.length; k++) {
    const idx = editIndices[k]
    // Nếu khoảng trống giữa 2 cụm sửa <= 2 * contextLines thì gộp thành 1 hunk; xa hơn thì tách hunk độc lập
    if (idx - curEnd - 1 <= contextLines * 2) {
      curEnd = idx
    } else {
      groups.push({ startOp: curStart, endOp: curEnd })
      curStart = idx
      curEnd = idx
    }
  }
  groups.push({ startOp: curStart, endOp: curEnd })

  return groups.map((g) => {
    const ctxStartOp = Math.max(0, g.startOp - contextLines)
    const ctxEndOp = Math.min(ops.length - 1, g.endOp + contextLines)

    const contextBefore: string[] = []
    for (let i = ctxStartOp; i < g.startOp; i++) {
      const op = ops[i]
      if (op.kind === 'eq') contextBefore.push(b.lines[op.bIdx])
    }
    const contextAfter: string[] = []
    for (let i = g.endOp + 1; i <= ctxEndOp; i++) {
      const op = ops[i]
      if (op.kind === 'eq') contextAfter.push(b.lines[op.bIdx])
    }

    const oldLines: string[] = []
    const newLines: string[] = []
    let firstA: number | null = null
    let firstB: number | null = null
    for (let i = g.startOp; i <= g.endOp; i++) {
      const op = ops[i]
      if (op.kind === 'eq') {
        oldLines.push(a.lines[op.aIdx])
        newLines.push(b.lines[op.bIdx])
        if (firstA === null) firstA = op.aIdx
        if (firstB === null) firstB = op.bIdx
      } else if (op.kind === 'del') {
        oldLines.push(a.lines[op.aIdx])
        if (firstA === null) firstA = op.aIdx
      } else {
        newLines.push(b.lines[op.bIdx])
        if (firstB === null) firstB = op.bIdx
      }
    }

    if (firstA === null) {
      // Pure insertion: tìm vị trí aIdx gần nhất trước g.startOp
      let prevA = 0
      for (let i = g.startOp - 1; i >= 0; i--) {
        const op = ops[i]
        if (op.kind === 'eq' || op.kind === 'del') {
          prevA = op.aIdx + 1
          break
        }
      }
      firstA = prevA
    }
    if (firstB === null) {
      // Pure deletion: tìm vị trí bIdx gần nhất trước g.startOp
      let prevB = 0
      for (let i = g.startOp - 1; i >= 0; i--) {
        const op = ops[i]
        if (op.kind === 'eq' || op.kind === 'ins') {
          prevB = op.bIdx + 1
          break
        }
      }
      firstB = prevB
    }

    return {
      aStart: firstA + 1,
      aCount: oldLines.length,
      bStart: firstB + 1,
      bCount: newLines.length,
      contextBefore,
      oldLines,
      newLines,
      contextAfter
    }
  })
}

function buildHunkPreviewDiff(chunk: RawEditChunk): string {
  const header = `@@ -${chunk.aStart},${chunk.aCount} +${chunk.bStart},${chunk.bCount} @@`
  const body: string[] = [header]
  for (const c of chunk.contextBefore) body.push(` ${c}`)
  for (const o of chunk.oldLines) body.push(`-${o}`)
  for (const n of chunk.newLines) body.push(`+${n}`)
  for (const c of chunk.contextAfter) body.push(` ${c}`)
  return body.join('\n')
}

function buildManualRollbackDiff(path: string, hunk: InternalHunkRecord, currentTextLF: string): string {
  const lines = [
    `--- ${path} (hiện tại trên đĩa — giữ nguyên bản người dùng)`,
    `+++ ${path} (đề xuất hoàn tác thủ công hunk ${hunk.item.hunk_id})`,
    `@@ -${hunk.item.new_start},${hunk.item.new_lines} +${hunk.item.old_start},${hunk.item.old_lines} @@`
  ]
  for (const line of hunk.newLines) lines.push(`-${line}`)
  for (const line of hunk.oldLines) lines.push(`+${line}`)
  if (!currentTextLF) lines.push('\\ Tệp hiện tại trống hoặc đã bị xoá')
  return lines.join('\n')
}

function readDiskSnapshotSafe(root: string, rawPath: string): DiskRawSnapshot {
  let rel: string
  try {
    rel = toProjectRelative(root, rawPath)
  } catch {
    return {
      exists: false,
      bytes: null,
      textLF: '',
      eol: 'LF',
      hasBom: false,
      sha256: null,
      version: null,
      errorReason: 'outside_project',
      errorDetail: `Đường dẫn nằm ngoài dự án: ${rawPath}`
    }
  }
  if (isProtectedRel(rel)) {
    return {
      exists: false,
      bytes: null,
      textLF: '',
      eol: 'LF',
      hasBom: false,
      sha256: null,
      version: null,
      errorReason: 'protected_path',
      errorDetail: `Tệp được bảo vệ không thể hoàn tác: ${rel}`
    }
  }
  let abs: string
  try {
    abs = resolveInside(root, rel)
  } catch (error) {
    const code = error instanceof FsError ? error.code : 'outside_project'
    const reason: HunkRollbackConflictReason = code === 'protected_path' ? 'protected_path' : 'outside_project'
    return {
      exists: false,
      bytes: null,
      textLF: '',
      eol: 'LF',
      hasBom: false,
      sha256: null,
      version: null,
      errorReason: reason,
      errorDetail: error instanceof Error ? error.message : String(error)
    }
  }
  try {
    const st = lstatSync(abs)
    if (st.isSymbolicLink()) {
      return {
        exists: true,
        bytes: null,
        textLF: '',
        eol: 'LF',
        hasBom: false,
        sha256: null,
        version: null,
        errorReason: 'symlink_blocked',
        errorDetail: `Từ chối ghi đè qua symlink: ${rel}`
      }
    }
    if (!st.isFile()) {
      return {
        exists: true,
        bytes: null,
        textLF: '',
        eol: 'LF',
        hasBom: false,
        sha256: null,
        version: null,
        errorReason: 'outside_project',
        errorDetail: `Đích không phải tệp thường: ${rel}`
      }
    }
    const bytes = readProjectFileBytes(root, rel)
    const sha256 = createHash('sha256').update(bytes).digest('hex')
    const decoded = detectBytesEolAndBom(bytes)
    return {
      exists: true,
      bytes,
      textLF: decoded.textLF,
      eol: decoded.eol,
      hasBom: decoded.hasBom,
      sha256,
      version: null
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT' || (error instanceof FsError && error.code === 'file_not_found')) {
      return {
        exists: false,
        bytes: null,
        textLF: '',
        eol: 'LF',
        hasBom: false,
        sha256: null,
        version: null
      }
    }
    if (error instanceof FsError && error.code === 'conflict') {
      return {
        exists: true,
        bytes: null,
        textLF: '',
        eol: 'LF',
        hasBom: false,
        sha256: null,
        version: null,
        errorReason: 'symlink_blocked',
        errorDetail: error.message
      }
    }
    return {
      exists: false,
      bytes: null,
      textLF: '',
      eol: 'LF',
      hasBom: false,
      sha256: null,
      version: null,
      errorReason: 'write_error',
      errorDetail: error instanceof Error ? error.message : String(error)
    }
  }
}

async function readDiskVersionSafe(root: string, rel: string): Promise<string | null> {
  try {
    const f = await readProjectFile(root, rel)
    return f.version
  } catch (error) {
    if (error instanceof FsError && error.code === 'file_not_found') return null
    throw error
  }
}

type MatchLocation =
  | { matched: true; startIndex: number; length: number }
  | { matched: false; reason: string }

function sequenceEquals(
  cache: LineCacheEntry,
  startIdx: number,
  expected: readonly string[],
  expectedHashes: readonly number[]
): boolean {
  if (startIdx < 0 || startIdx + expected.length > cache.lines.length) return false
  for (let i = 0; i < expected.length; i++) {
    if (cache.hashes[startIdx + i] !== expectedHashes[i] || cache.lines[startIdx + i] !== expected[i]) {
      return false
    }
  }
  return true
}

/**
 * Khớp một hunk trong `LineCache` của tệp hiện tại trên đĩa (`zed@2664a0aa1e`):
 * - Nếu nội dung mới của hunk (`newLines`) trùng khớp chính xác tại vị trí cũ hoặc vị trí dịch chuyển duy nhất
 *   (do người dùng sửa xen kẽ ngoài vùng hunk), trả về vị trí khớp duy nhất để hoàn tác mà không đụng phần sửa của người dùng.
 * - Nếu người dùng sửa đè lên chính vùng hunk hoặc không khớp duy nhất, từ chối và báo xung đột (`interleaved_user_edit`).
 */
function matchHunkInCurrentCache(
  currentCache: LineCacheEntry,
  hunk: InternalHunkRecord
): MatchLocation {
  const { contextBefore, newLines, contextAfter } = hunk
  const expectedStart = Math.max(0, hunk.item.new_start - 1)

  if (newLines.length === 0) {
    // Hunk đã xoá dòng: cần contextBefore + contextAfter khớp để xác định vị trí chèn lại chính xác
    const combined = [...contextBefore, ...contextAfter]
    if (combined.length === 0) {
      if (currentCache.lines.length === 0) return { matched: true, startIndex: 0, length: 0 }
      return { matched: false, reason: 'Nội dung tệp đã thay đổi sau tác vụ AI, không đủ ngữ cảnh để chèn lại dòng đã xoá.' }
    }
    const combinedHashes = combined.map(fnv1a32)
    const anchorAt = Math.max(0, expectedStart - contextBefore.length)
    if (sequenceEquals(currentCache, anchorAt, combined, combinedHashes)) {
      return { matched: true, startIndex: anchorAt + contextBefore.length, length: 0 }
    }
    const candidates = currentCache.indexByHash.get(combinedHashes[0]) ?? []
    const hits: number[] = []
    for (const pos of candidates) {
      if (sequenceEquals(currentCache, pos, combined, combinedHashes)) {
        hits.push(pos + contextBefore.length)
      }
    }
    if (hits.length === 1) return { matched: true, startIndex: hits[0], length: 0 }
    return {
      matched: false,
      reason: hits.length > 1
        ? 'Vị trí hoàn tác dòng đã xoá bị mơ hồ do người dùng sửa xen kẽ.'
        : 'Vùng quanh dòng đã xoá đã bị người dùng sửa đổi; giữ nguyên bản người dùng.'
    }
  }

  const newHashes = newLines.map(fnv1a32)
  const withCtx = [...contextBefore, ...newLines, ...contextAfter]
  const withCtxHashes = withCtx.map(fnv1a32)
  const ctxAnchor = Math.max(0, expectedStart - contextBefore.length)

  // 1. Khớp đúng vị trí + đầy đủ context
  if (withCtx.length > newLines.length && sequenceEquals(currentCache, ctxAnchor, withCtx, withCtxHashes)) {
    return { matched: true, startIndex: ctxAnchor + contextBefore.length, length: newLines.length }
  }
  // 2. Khớp đúng vị trí các dòng của chính hunk (khi người dùng sửa ngay sát ngoài hunk mà không đụng dòng hunk)
  if (sequenceEquals(currentCache, expectedStart, newLines, newHashes)) {
    return { matched: true, startIndex: expectedStart, length: newLines.length }
  }
  // 3. Tìm kiếm toàn tệp qua bảng băm LineCache: ưu tiên khớp kèm context, sau đó khớp duy nhất `newLines`
  if (withCtx.length > newLines.length) {
    const ctxCandidates = currentCache.indexByHash.get(withCtxHashes[0]) ?? []
    const ctxHits: number[] = []
    for (const pos of ctxCandidates) {
      if (sequenceEquals(currentCache, pos, withCtx, withCtxHashes)) {
        ctxHits.push(pos + contextBefore.length)
      }
    }
    if (ctxHits.length === 1) {
      return { matched: true, startIndex: ctxHits[0], length: newLines.length }
    }
  }

  const candidates = currentCache.indexByHash.get(newHashes[0]) ?? []
  const hits: number[] = []
  for (const pos of candidates) {
    if (sequenceEquals(currentCache, pos, newLines, newHashes)) hits.push(pos)
  }
  if (hits.length === 1) {
    return { matched: true, startIndex: hits[0], length: newLines.length }
  }
  if (hits.length > 1) {
    return {
      matched: false,
      reason: 'Tìm thấy nhiều đoạn trùng khớp sau khi người dùng sửa tệp; không tự đoán vị trí hoàn tác.'
    }
  }
  return {
    matched: false,
    reason: 'Người dùng đã sửa đổi trực tiếp trong vùng hunk; giữ nguyên 100% nội dung người dùng.'
  }
}

function extractInternalHunksFromStore(
  root: string,
  store: CheckpointStore,
  requiredGroupsInput: readonly HunkRequiredGroupInput[] = []
): {
  records: InternalHunkRecord[]
  diskByPath: Map<string, DiskRawSnapshot>
  requiredGroups: Array<{ group_id: string; hunk_ids: string[]; reason: string }>
} {
  const details = store.listDetailed()
  const diskByPath = new Map<string, DiskRawSnapshot>()
  const records: InternalHunkRecord[] = []

  const groupByHunk = new Map<string, { group_id: string; siblings: string[] }>()
  const requiredGroups = requiredGroupsInput.map((g) => ({
    group_id: g.group_id,
    hunk_ids: [...new Set(g.hunk_ids)],
    reason: g.reason
  }))
  for (const g of requiredGroups) {
    for (const hid of g.hunk_ids) {
      groupByHunk.set(hid, { group_id: g.group_id, siblings: g.hunk_ids.filter((x) => x !== hid) })
    }
  }

  for (const rec of details) {
    if (rec.state === 'restored') continue
    const disk = diskByPath.get(rec.path) ?? readDiskSnapshotSafe(root, rec.path)
    diskByPath.set(rec.path, disk)

    const beforeLF = rec.before.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
    const afterLF = rec.after.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
    const beforeCache = buildLineCache(beforeLF)
    const afterCache = buildLineCache(afterLF)
    const currentCache = disk.exists && !disk.errorReason ? buildLineCache(disk.textLF) : null
    const beforeSha = sha256Digest(beforeLF)
    const afterSha = sha256Digest(afterLF)
    const eol: DetectedEol = disk.exists && !disk.errorReason ? disk.eol : eolLabelFromMeta(rec.eol)
    const hasBom = disk.exists && !disk.errorReason ? disk.hasBom : rec.bom

    let chunks = groupDiffHunks(beforeCache, afterCache, 2)
    if (chunks.length === 0 && (rec.created || rec.deleted)) {
      chunks = [{
        aStart: 1,
        aCount: beforeCache.lines.length,
        bStart: 1,
        bCount: afterCache.lines.length,
        contextBefore: [],
        oldLines: beforeCache.lines,
        newLines: afterCache.lines,
        contextAfter: []
      }]
    }

    for (let idx = 0; idx < chunks.length; idx++) {
      const chunk = chunks[idx]
      const previewDiff = buildHunkPreviewDiff(chunk)
      const hunkId = `${rec.id.slice(0, 8)}:${idx}:${createHash('sha256').update(`${rec.path}\0${previewDiff}`).digest('hex').slice(0, 10)}`
      const groupMeta = groupByHunk.get(hunkId)

      let canRestore = true
      let conflictReason: string | null = null

      if (disk.errorReason) {
        canRestore = false
        conflictReason = disk.errorReason
      } else if (rec.state !== 'applied' || rec.afterVersion === undefined) {
        canRestore = false
        conflictReason = 'missing_checkpoint'
      } else if (rec.deleted) {
        if (disk.exists) {
          canRestore = false
          conflictReason = 'interleaved_user_edit'
        }
      } else if (!disk.exists || !currentCache) {
        canRestore = false
        conflictReason = 'interleaved_user_edit'
      } else if (disk.textLF !== afterLF) {
        const match = matchHunkInCurrentCache(currentCache, {
          item: {
            hunk_id: hunkId,
            checkpoint_id: rec.id,
            path: rec.path,
            old_start: chunk.aStart,
            old_lines: chunk.aCount,
            new_start: chunk.bStart,
            new_lines: chunk.bCount,
            before_sha256: beforeSha,
            after_sha256: afterSha,
            current_sha256: disk.sha256,
            eol,
            has_bom: hasBom,
            can_restore: true
          },
          checkpoint: rec,
          contextBefore: chunk.contextBefore,
          oldLines: chunk.oldLines,
          newLines: chunk.newLines,
          contextAfter: chunk.contextAfter
        })
        if (!match.matched) {
          canRestore = false
          conflictReason = 'interleaved_user_edit'
        }
      }

      const item: HunkRollbackPreviewItem = {
        hunk_id: hunkId,
        checkpoint_id: rec.id,
        path: rec.path,
        old_start: chunk.aStart,
        old_lines: chunk.aCount,
        new_start: chunk.bStart,
        new_lines: chunk.bCount,
        before_sha256: beforeSha,
        after_sha256: afterSha,
        current_sha256: disk.sha256,
        eol,
        has_bom: hasBom,
        ...(groupMeta ? { group_id: groupMeta.group_id, dependent_hunk_ids: groupMeta.siblings } : {}),
        can_restore: canRestore,
        conflict_reason: conflictReason,
        preview_diff: previewDiff
      }

      records.push({
        item,
        checkpoint: rec,
        contextBefore: chunk.contextBefore,
        oldLines: chunk.oldLines,
        newLines: chunk.newLines,
        contextAfter: chunk.contextAfter
      })
    }
  }

  return { records, diskByPath, requiredGroups }
}

/** Dựng bản xem trước hoàn tác theo từng hunk (chỉ đọc, 0 ghi đĩa). */
export function buildHunkRollbackPreview(
  store: CheckpointStore,
  opts: {
    sessionId?: string
    selectedHunkIds?: string[]
    requiredGroups?: HunkRequiredGroupInput[]
  } = {}
): { preview: HunkRollbackPreview; internal: InternalHunkRecord[]; diskByPath: Map<string, DiskRawSnapshot> } {
  const root = store.getRoot()
  const { records, diskByPath, requiredGroups } = extractInternalHunksFromStore(root, store, opts.requiredGroups)
  const allIds = records.map((r) => r.item.hunk_id)
  const selectedIds = opts.selectedHunkIds ? [...new Set(opts.selectedHunkIds)] : allIds
  const selectedSet = new Set(selectedIds)
  const conflicts: HunkRollbackConflict[] = []

  if (store.hasPendingCommand()) {
    conflicts.push({
      hunk_id: 'command-pending',
      path: '.',
      reason: 'missing_checkpoint',
      detail: 'Có lệnh shell chưa đối chiếu checkpoint. Cần kiểm tra trước khi hoàn tác.',
      user_file_preserved: true
    })
  }

  // Kiểm tra nhóm phụ thuộc bắt buộc: không được chọn một phần nhóm
  for (const grp of requiredGroups) {
    const picked = grp.hunk_ids.filter((id) => selectedSet.has(id))
    if (picked.length > 0 && picked.length < grp.hunk_ids.length) {
      const missingIds = grp.hunk_ids.filter((id) => !selectedSet.has(id))
      for (const hid of picked) {
        const rec = records.find((r) => r.item.hunk_id === hid)
        conflicts.push({
          hunk_id: hid,
          checkpoint_id: rec?.checkpoint.id,
          path: rec?.item.path ?? '.',
          reason: 'dependent_hunk_unselected',
          detail: `Hunk phụ thuộc thuộc nhóm "${grp.group_id}" (${grp.reason}); thiếu các hunk đi cùng: ${missingIds.join(', ')}`,
          user_file_preserved: true
        })
      }
    }
  }

  for (const r of records) {
    if (!selectedSet.has(r.item.hunk_id)) continue
    if (!r.item.can_restore) {
      const disk = diskByPath.get(r.item.path)
      const reason = (r.item.conflict_reason ?? 'interleaved_user_edit') as HunkRollbackConflictReason
      conflicts.push({
        hunk_id: r.item.hunk_id,
        checkpoint_id: r.checkpoint.id,
        path: r.item.path,
        reason,
        detail: disk?.errorDetail ?? 'Nội dung hiện tại có sửa đổi xen kẽ của người dùng hoặc đường dẫn không hợp lệ; giữ nguyên bản người dùng.',
        user_file_preserved: true,
        expected_after_sha256: r.item.after_sha256,
        actual_sha256: disk?.sha256 ?? null,
        manual_diff: disk ? buildManualRollbackDiff(r.item.path, r, disk.textLF) : null
      })
    }
  }

  const preview: HunkRollbackPreview = {
    sessionId: opts.sessionId ?? 'default',
    taskId: store.getTaskId(),
    selectedHunkIds: selectedIds,
    hunks: records.map((r) => r.item),
    requiredGroups,
    conflicts,
    can_apply: conflicts.length === 0 && selectedIds.some((id) => records.some((r) => r.item.hunk_id === id)),
    preserved_preview: true
  }

  return { preview, internal: records, diskByPath }
}

function buildRestoredMixedOrUniformContent(
  disk: DiskRawSnapshot,
  rec: CheckpointFileDetail,
  hunkLocations: Array<{ hunk: InternalHunkRecord; startIndex: number; length: number }>
): { textLF: string; eol: '\n' | '\r\n'; bom: boolean } {
  const currentCache = buildLineCache(disk.textLF)
  const sorted = [...hunkLocations].sort((a, b) => b.startIndex - a.startIndex)
  const lines = [...currentCache.lines]
  for (const loc of sorted) {
    lines.splice(loc.startIndex, loc.length, ...loc.hunk.oldLines)
  }
  const beforeLF = rec.before.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
  const beforeEndsNewline = beforeLF.endsWith('\n')
  const endsWithNewline = lines.length > 0 && (currentCache.endsWithNewline || beforeEndsNewline)
  const eol: '\n' | '\r\n' = disk.eol === 'CRLF' ? '\r\n' : disk.eol === 'LF' ? '\n' : rec.eol
  const bom = disk.hasBom || rec.bom
  return {
    textLF: joinLinesLF(lines, endsWithNewline),
    eol,
    bom
  }
}

/**
 * Thực thi hoàn tác theo từng hunk đã chọn với:
 * - Cổng chế độ & duyệt (`assertCodeRollbackAllowed`)
 * - Kiểm tra đường dẫn (`resolveInside`, `isProtectedRel`, chặn symlink, `assertEditable`)
 * - Khớp patch qua `LineCache` (`zed@2664a0aa1e`): giữ nguyên 100% byte sửa xen kẽ của người dùng ngoài hunk; báo xung đột nếu chồng đè
 * - Giữ nguyên EOL (`\r\n`/`\n`) & UTF-8 BOM
 * - Rollback nguyên tử đa tệp khi lỗi ghi giữa chừng + báo `files_not_restored` + `preserved_preview: true` (`code-review-graph #1222`)
 */
export async function executeHunkRollback(
  store: CheckpointStore,
  opts: HunkRollbackOptions & { mode: AgentMode; approved: boolean }
): Promise<HunkRollbackResult> {
  assertCodeRollbackAllowed({ mode: opts.mode, approved: opts.approved })
  const root = store.getRoot()
  const writeImpl = opts.writeHooks?.writeProjectFileImpl ?? writeProjectFile
  const deleteImpl = opts.writeHooks?.deleteProjectFileImpl ?? deleteProjectFile

  const { preview, internal, diskByPath } = buildHunkRollbackPreview(store, {
    sessionId: opts.sessionId,
    selectedHunkIds: opts.hunkIds,
    requiredGroups: opts.requiredGroups
  })

  const selectedSet = new Set(preview.selectedHunkIds ?? [])
  const selectedRecords = internal.filter((r) => selectedSet.has(r.item.hunk_id))
  const unselectedFiles = new Set(
    internal
      .filter((r) => !selectedSet.has(r.item.hunk_id))
      .map((r) => r.item.path)
  )

  const conflictedHunks: HunkRollbackConflict[] = []
  const blockedHunkIds = new Set<string>()
  for (const c of preview.conflicts) {
    conflictedHunks.push(c)
    if (c.hunk_id && c.hunk_id !== 'command-pending') blockedHunkIds.add(c.hunk_id)
  }

  // Nếu có xung đột thuộc một requiredGroup -> chặn cả nhóm để không phá toàn vẹn phụ thuộc
  for (const grp of preview.requiredGroups) {
    const touchesGroup = grp.hunk_ids.some((id) => selectedSet.has(id))
    if (!touchesGroup) continue
    const groupBlocked = grp.hunk_ids.some((id) => blockedHunkIds.has(id) || !selectedSet.has(id))
    if (groupBlocked) {
      for (const hid of grp.hunk_ids) {
        if (!blockedHunkIds.has(hid)) {
          blockedHunkIds.add(hid)
          const rec = selectedRecords.find((r) => r.item.hunk_id === hid)
          if (rec) {
            conflictedHunks.push({
              hunk_id: hid,
              checkpoint_id: rec.checkpoint.id,
              path: rec.item.path,
              reason: 'dependent_hunk_unselected',
              detail: `Không thể hoàn tác riêng hunk trong nhóm phụ thuộc "${grp.group_id}" khi có hunk cùng nhóm bị xung đột hoặc chưa chọn.`,
              user_file_preserved: true
            })
          }
        }
      }
    }
  }

  if (store.hasPendingCommand()) {
    return {
      sessionId: preview.sessionId,
      taskId: preview.taskId,
      applied_hunks: [],
      conflicted_hunks: conflictedHunks,
      files_not_restored: [],
      preserved_preview: true,
      eol_preserved: true,
      restored_files: []
    }
  }

  // Gom các hunk có thể khôi phục theo từng tệp (theo thứ tự ngược lại của checkpoint)
  const byFile = new Map<string, InternalHunkRecord[]>()
  for (const rec of selectedRecords) {
    if (blockedHunkIds.has(rec.item.hunk_id)) continue
    const list = byFile.get(rec.item.path) ?? []
    list.push(rec)
    byFile.set(rec.item.path, list)
  }

  type PlannedWrite = {
    path: string
    rec: CheckpointFileDetail
    hunks: InternalHunkRecord[]
    action: 'write' | 'delete' | 'recreate'
    nextTextLF: string
    eol: '\n' | '\r\n'
    bom: boolean
    expectedVersion: string | null
    preRollbackDisk: DiskRawSnapshot
    allFileHunksSelected: boolean
  }

  const plannedWrites: PlannedWrite[] = []
  for (const [path, fileHunks] of byFile.entries()) {
    const rec = fileHunks[0].checkpoint
    const totalForFile = internal.filter((r) => r.item.path === path).length
    const allFileHunksSelected = fileHunks.length === totalForFile
    const disk = diskByPath.get(path) ?? readDiskSnapshotSafe(root, path)

    if (disk.errorReason) {
      for (const fh of fileHunks) {
        conflictedHunks.push({
          hunk_id: fh.item.hunk_id,
          checkpoint_id: rec.id,
          path,
          reason: disk.errorReason,
          detail: disk.errorDetail ?? 'Đường dẫn không hợp lệ để hoàn tác',
          user_file_preserved: true
        })
      }
      continue
    }

    try {
      store.assertEditablePath(path)
    } catch (error) {
      for (const fh of fileHunks) {
        conflictedHunks.push({
          hunk_id: fh.item.hunk_id,
          checkpoint_id: rec.id,
          path,
          reason: 'interleaved_user_edit',
          detail: error instanceof Error ? error.message : String(error),
          user_file_preserved: true
        })
      }
      continue
    }

    if (rec.deleted) {
      if (disk.exists) {
        for (const fh of fileHunks) {
          conflictedHunks.push({
            hunk_id: fh.item.hunk_id,
            checkpoint_id: rec.id,
            path,
            reason: 'interleaved_user_edit',
            detail: 'Tệp đã được người dùng tạo lại trên đĩa; giữ nguyên bản người dùng.',
            user_file_preserved: true,
            actual_sha256: disk.sha256
          })
        }
        continue
      }
      plannedWrites.push({
        path,
        rec,
        hunks: fileHunks,
        action: 'recreate',
        nextTextLF: rec.before.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n'),
        eol: rec.eol,
        bom: rec.bom,
        expectedVersion: null,
        preRollbackDisk: disk,
        allFileHunksSelected: true
      })
      continue
    }

    const expectedVersion = await readDiskVersionSafe(root, path)
    if (rec.created && allFileHunksSelected && disk.exists && disk.textLF === rec.after.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')) {
      if (!expectedVersion) {
        for (const fh of fileHunks) {
          conflictedHunks.push({
            hunk_id: fh.item.hunk_id,
            checkpoint_id: rec.id,
            path,
            reason: 'interleaved_user_edit',
            detail: 'Không xác minh được phiên bản tệp mới tạo để xoá an toàn.',
            user_file_preserved: true
          })
        }
        continue
      }
      plannedWrites.push({
        path,
        rec,
        hunks: fileHunks,
        action: 'delete',
        nextTextLF: '',
        eol: rec.eol,
        bom: rec.bom,
        expectedVersion,
        preRollbackDisk: disk,
        allFileHunksSelected: true
      })
      continue
    }

    // Khớp từng hunk qua LineCache và kiểm không chồng lấn vùng dòng
    const currentCache = buildLineCache(disk.textLF)
    const matchedLocs: Array<{ hunk: InternalHunkRecord; startIndex: number; length: number }> = []
    let hasFileMatchError = false
    for (const fh of fileHunks) {
      const match = matchHunkInCurrentCache(currentCache, fh)
      if (!match.matched) {
        hasFileMatchError = true
        conflictedHunks.push({
          hunk_id: fh.item.hunk_id,
          checkpoint_id: rec.id,
          path,
          reason: 'interleaved_user_edit',
          detail: match.reason,
          user_file_preserved: true,
          expected_after_sha256: fh.item.after_sha256,
          actual_sha256: disk.sha256,
          manual_diff: buildManualRollbackDiff(path, fh, disk.textLF)
        })
      } else {
        matchedLocs.push({ hunk: fh, startIndex: match.startIndex, length: match.length })
      }
    }

    if (matchedLocs.length === 0) continue

    // Kiểm tra các vị trí khớp trong cùng tệp không chồng đè nhau
    const sortedAsc = [...matchedLocs].sort((a, b) => a.startIndex - b.startIndex)
    let overlapping = false
    for (let i = 1; i < sortedAsc.length; i++) {
      const prevEnd = sortedAsc[i - 1].startIndex + sortedAsc[i - 1].length
      if (sortedAsc[i].startIndex < prevEnd) {
        overlapping = true
        break
      }
    }
    if (overlapping) {
      for (const loc of matchedLocs) {
        conflictedHunks.push({
          hunk_id: loc.hunk.item.hunk_id,
          checkpoint_id: rec.id,
          path,
          reason: 'interleaved_user_edit',
          detail: 'Các hunk khớp chồng đè nhau sau khi sửa tệp; cần đối chiếu thủ công.',
          user_file_preserved: true,
          expected_after_sha256: loc.hunk.item.after_sha256,
          actual_sha256: disk.sha256
        })
      }
      continue
    }

    const built = buildRestoredMixedOrUniformContent(disk, rec, matchedLocs)
    const afterLF = rec.after.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
    const beforeLF = rec.before.replace(/^\uFEFF/, '').replace(/\r\n/g, '\n')
    const exactFullRestore = allFileHunksSelected && !hasFileMatchError && disk.textLF === afterLF
    plannedWrites.push({
      path,
      rec,
      hunks: matchedLocs.map((m) => m.hunk),
      action: 'write',
      nextTextLF: exactFullRestore ? beforeLF : built.textLF,
      eol: built.eol,
      bom: built.bom,
      expectedVersion,
      preRollbackDisk: disk,
      allFileHunksSelected: exactFullRestore
    })
  }

  // Thực thi ghi và chuẩn bị hoàn tác nguyên tử nếu có lỗi ghi giữa chừng
  const writtenBackups: Array<{ plan: PlannedWrite; writtenVersion: string | null }> = []
  const filesNotRestored: Array<{ path: string; reason: string }> = []
  let writeFailureOccurred = false

  for (const plan of plannedWrites) {
    try {
      await opts.writeHooks?.beforeWrite?.(plan.path)
      if (plan.action === 'delete') {
        if (!plan.expectedVersion) throw new FsError('conflict', `Thiếu phiên bản tệp để xoá: ${plan.path}`)
        await deleteImpl(root, plan.path, plan.expectedVersion, () => store.assertEditablePath(plan.path))
        writtenBackups.push({ plan, writtenVersion: null })
      } else {
        const rev: FileRevision = await writeImpl(
          root,
          plan.path,
          plan.nextTextLF,
          { eol: plan.eol, bom: plan.bom, expectedVersion: plan.expectedVersion },
          { assertNotCancelled: () => store.assertEditablePath(plan.path) }
        )
        writtenBackups.push({ plan, writtenVersion: rev.version })
      }
    } catch (error) {
      writeFailureOccurred = true
      const reason = error instanceof Error ? error.message : String(error)
      filesNotRestored.push({ path: plan.path, reason })
      break
    }
  }

  if (writeFailureOccurred) {
    // Hoàn tác nguyên tử các tệp đã ghi ở lượt này về trạng thái ngay trước rollback
    for (const entry of [...writtenBackups].reverse()) {
      const { plan, writtenVersion } = entry
      try {
        if (plan.action === 'recreate') {
          if (writtenVersion) {
            await deleteImpl(root, plan.path, writtenVersion)
          } else {
            const curVer = await readDiskVersionSafe(root, plan.path)
            if (curVer) await deleteImpl(root, plan.path, curVer)
          }
        } else if (plan.preRollbackDisk.exists) {
          const preEol: '\n' | '\r\n' = plan.preRollbackDisk.eol === 'CRLF' ? '\r\n' : plan.preRollbackDisk.eol === 'LF' ? '\n' : plan.rec.eol
          const curVer = writtenVersion ?? await readDiskVersionSafe(root, plan.path)
          await writeImpl(
            root,
            plan.path,
            plan.preRollbackDisk.textLF,
            { eol: preEol, bom: plan.preRollbackDisk.hasBom, expectedVersion: curVer }
          )
        }
        filesNotRestored.push({
          path: plan.path,
          reason: 'Đã hoàn tác nguyên tử về trạng thái trước rollback do lỗi ghi tệp khác.'
        })
      } catch (compErr) {
        filesNotRestored.push({
          path: plan.path,
          reason: `Lỗi khi hoàn tác nguyên tử: ${compErr instanceof Error ? compErr.message : String(compErr)}`
        })
      }
    }

    // Các tệp chưa kịp ghi trong plannedWrites cũng nằm trong files_not_restored
    const reported = new Set(filesNotRestored.map((f) => f.path))
    for (const plan of plannedWrites) {
      if (!reported.has(plan.path)) {
        filesNotRestored.push({ path: plan.path, reason: 'Bị huỷ do lỗi ghi tệp trước đó.' })
      }
    }

    return {
      sessionId: preview.sessionId,
      taskId: preview.taskId,
      applied_hunks: [],
      conflicted_hunks: conflictedHunks,
      files_not_restored: filesNotRestored,
      preserved_preview: true,
      eol_preserved: true,
      restored_files: [],
      untouched_files_verified: [...unselectedFiles].filter((p) => !reported.has(p)),
      atomic_aborted: true
    }
  }

  // Cập nhật CheckpointStore cho những tệp đã ghi thành công
  const checkpointUpdates: Array<{
    path: string
    state: 'applied' | 'restored'
    after: string
    afterVersion: string | null
    deleted?: boolean
  }> = []
  const appliedHunkIds: string[] = []
  const restoredFiles: string[] = []

  for (const { plan, writtenVersion } of writtenBackups) {
    restoredFiles.push(plan.path)
    for (const h of plan.hunks) appliedHunkIds.push(h.item.hunk_id)
    const fullyRestored = plan.allFileHunksSelected || plan.action === 'delete' || plan.action === 'recreate'
    checkpointUpdates.push({
      path: plan.path,
      state: fullyRestored ? 'restored' : 'applied',
      after: plan.nextTextLF,
      afterVersion: writtenVersion,
      ...(plan.action === 'delete' ? { deleted: true } : plan.action === 'recreate' ? { deleted: false } : {})
    })
  }
  await store.applyHunkUpdates(checkpointUpdates)

  const untouchedVerified: string[] = []
  for (const path of unselectedFiles) {
    if (!restoredFiles.includes(path)) untouchedVerified.push(path)
  }

  return {
    sessionId: preview.sessionId,
    taskId: preview.taskId,
    applied_hunks: appliedHunkIds,
    conflicted_hunks: conflictedHunks,
    files_not_restored: [],
    preserved_preview: conflictedHunks.length > 0,
    eol_preserved: true,
    restored_files: restoredFiles,
    untouched_files_verified: untouchedVerified,
    atomic_aborted: false
  }
}
