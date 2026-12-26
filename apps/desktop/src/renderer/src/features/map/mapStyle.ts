import type { MapNode } from '@nexgraph/contracts/graph-types'

// Màu cụm và cỡ nút/cạnh của thẻ Bản đồ. Màu cụm chỉ để phân biệt, không mang ý nghĩa như màu ngữ nghĩa.
export const PALETTE = ['#3257f0', '#0a9c99', '#7a4df2', '#e23d94', '#e0a100', '#1c9a5b', '#e07a00', '#2b9be0', '#b0522d', '#5d6685']

export const communityColor = (c: number | null, palette = PALETTE, muted = '#9aa5b1'): string =>
  c == null ? muted : palette[((c % palette.length) + palette.length) % palette.length]

export const nodeSize = (files: number): number => Math.min(28, Math.max(4, 4 + 2 * Math.sqrt(files)))

export const edgeSize = (weight: number): number => Math.min(6, 0.5 + Math.log2(1 + weight) / 2)

function normalizeRefPath(rawId: string): string {
  let s = rawId.trim().replace(/\\/g, '/')
  if (s.startsWith('file:')) s = s.slice('file:'.length)
  else if (s.startsWith('dir:')) s = s.slice('dir:'.length)
  const dblColon = s.indexOf('::')
  if (dblColon > 0) s = s.slice(0, dblColon)
  const hash = s.indexOf('#')
  if (hash > 0) s = s.slice(0, hash)
  while (s.startsWith('./')) s = s.slice(2)
  return s.replace(/\/+$/, '')
}

/**
 * Ánh xạ ID từ engine (vd. `src/a.ts#file`, `src/a.ts::fn#function`, `src/a.ts`) sang đúng ID nút đang hiển thị trên Map (`file:...`, `dir:...`).
 */
export function resolveMapNodeId(rawId: string, nodes: readonly MapNode[]): string | null {
  if (!rawId || nodes.length === 0) return null
  if (nodes.some((n) => n.id === rawId)) return rawId
  const norm = normalizeRefPath(rawId)
  if (!norm) return null
  const exactFile = `file:${norm}`
  const exactDir = `dir:${norm}`
  for (const n of nodes) {
    if (n.id === exactFile || n.id === exactDir || n.id === norm) return n.id
  }
  let bestDir: string | null = null
  let bestLen = -1
  for (const n of nodes) {
    if (!n.id.startsWith('dir:')) continue
    const dirPath = n.id.slice('dir:'.length).replace(/\/+$/, '')
    if (!dirPath) continue
    if (norm === dirPath || norm.startsWith(`${dirPath}/`)) {
      if (dirPath.length > bestLen) {
        bestLen = dirPath.length
        bestDir = n.id
      }
    }
  }
  return bestDir
}
