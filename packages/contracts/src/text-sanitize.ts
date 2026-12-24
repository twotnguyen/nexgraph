/**
 * Bộ lọc và chuẩn hoá chuỗi hiển thị / prompt dùng chung giữa Main và Renderer (`G008`).
 * - `escapeDisplayIdentifier`: thoát ký tự ẩn, Bidi, zero-width, C0/C1 và variation selectors thành `\u{XXXX}`.
 * - `scrubPromptWhitespace`: clean-room từ `zed@db0cc69ec8`, loại bỏ ký tự tàng hình và gộp dòng trống thừa.
 * - `formatSnippetWithPathAnchor`: clean-room từ `wu@8ef0cdaf`, sao chép trích đoạn kèm neo `relative/path:start-end`.
 */

function isEscapedIdentifierCodePoint(cp: number): boolean {
  // C0 control characters (U+0000..U+001F) & DEL/C1 (U+007F..U+009F)
  if (cp <= 0x001f || (cp >= 0x007f && cp <= 0x009f)) return true
  // Arabic Letter Mark
  if (cp === 0x061c) return true
  // Zero-width & directional marks (U+200B..U+200F: ZWSP, ZWNJ, ZWJ, LRM, RLM)
  if (cp >= 0x200b && cp <= 0x200f) return true
  // Bidi embeddings / overrides (U+202A..U+202E)
  if (cp >= 0x202a && cp <= 0x202e) return true
  // Bidi isolates (U+2066..U+2069)
  if (cp >= 0x2066 && cp <= 0x2069) return true
  // Variation Selectors (U+FE00..U+FE0F) & BOM/ZWNBSP (U+FEFF)
  if ((cp >= 0xfe00 && cp <= 0xfe0f) || cp === 0xfeff) return true
  // Variation Selectors Supplement (U+E0100..U+E01EF)
  if (cp >= 0xe0100 && cp <= 0xe01ef) return true
  return false
}

/**
 * Thoát các ký tự điều hướng Bidi, vô hình, zero-width, điều khiển C0/C1 và variation selectors
 * thành dạng thấy được `\u{XXXX}` trên tên symbol, community, flow, tệp và chip điều hướng.
 */
export function escapeDisplayIdentifier(value: string): string {
  if (!value) return value
  let changed = false
  let out = ''
  for (const ch of value) {
    const cp = ch.codePointAt(0)
    if (cp !== undefined && isEscapedIdentifierCodePoint(cp)) {
      changed = true
      out += `\\u{${cp.toString(16).toUpperCase().padStart(4, '0')}}`
    } else {
      out += ch
    }
  }
  return changed ? out : value
}

function isInvisiblePaddingCodePoint(cp: number): boolean {
  // Giữ \n (0x0A) và \t (0x09); loại bỏ C0 còn lại, DEL/C1, Bidi, zero-width, BOM và variation selectors.
  if (cp === 0x0009 || cp === 0x000a) return false
  if (cp <= 0x001f || (cp >= 0x007f && cp <= 0x009f)) return true
  if (cp === 0x061c) return true
  if (cp >= 0x200b && cp <= 0x200f) return true
  if (cp >= 0x202a && cp <= 0x202e) return true
  if (cp >= 0x2066 && cp <= 0x2069) return true
  if ((cp >= 0xfe00 && cp <= 0xfe0f) || cp === 0xfeff) return true
  if (cp >= 0xe0100 && cp <= 0xe01ef) return true
  return false
}

/**
 * Clean-room `zed@db0cc69ec8`: khử ký tự tàng hình/zero-width/Bidi/C1/variation selectors và gộp khối
 * dòng trống thừa khi nhận prompt hoặc liên kết ngoài dán vào composer, tránh che giấu chỉ dẫn ngoài vùng xem trước.
 */
export function scrubPromptWhitespace(value: string): string {
  if (!value) return ''
  const normalizedLines = value.replace(/\r\n?/g, '\n')
  let stripped = ''
  for (const ch of normalizedLines) {
    const cp = ch.codePointAt(0)
    if (cp === undefined) continue
    if (cp === 0x2028 || cp === 0x2029) {
      stripped += '\n'
    } else if (
      cp === 0x00a0 ||
      cp === 0x1680 ||
      (cp >= 0x2000 && cp <= 0x200a) ||
      cp === 0x202f ||
      cp === 0x205f ||
      cp === 0x3000
    ) {
      stripped += ' '
    } else if (!isInvisiblePaddingCodePoint(cp)) {
      stripped += ch
    }
  }
  return stripped
    .replace(/^[ \t]+$/gm, '')
    .replace(/\n{3,}/g, '\n\n')
    .replace(/^\n+|\n+$/g, '')
}

/**
 * Clean-room `wu@8ef0cdaf`: định dạng trích đoạn mã kèm neo đường dẫn `relative/path:start-end`
 * để sao chép nhanh từ snippet, xem trước hoặc vùng chọn editor.
 */
export function formatSnippetWithPathAnchor(params: {
  file: string
  start?: number
  end?: number
  text: string
}): string {
  const cleanFile = params.file.replace(/\\/g, '/').replace(/^\.\//, '').trim()
  const rawBody = params.text.replace(/\r\n?/g, '\n').replace(/\n+$/, '')
  const lineCount = rawBody ? rawBody.split('\n').length : 1
  const start = typeof params.start === 'number' && Number.isSafeInteger(params.start) && params.start >= 1 ? params.start : 1
  const end =
    typeof params.end === 'number' && Number.isSafeInteger(params.end) && params.end >= start
      ? params.end
      : start + Math.max(0, lineCount - 1)
  const anchor = `${cleanFile}:${start}-${end}`
  const fence = rawBody.includes('```') ? '````' : '```'
  return `${anchor}\n${fence}\n${rawBody}\n${fence}`
}
