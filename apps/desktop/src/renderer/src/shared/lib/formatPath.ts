/**
 * Rút gọn đường dẫn dài ở giữa để luôn giữ rõ gốc và 2 thư mục cuối (tên dự án không bị cắt mất).
 * Đường dẫn đầy đủ vẫn luôn đặt ở thuộc tính `title`.
 */
export function shortPath(fullPath: string, maxLen = 54): string {
  if (!fullPath || fullPath.length <= maxLen) return fullPath
  const sep = fullPath.includes('\\') && !fullPath.includes('/') ? '\\' : '/'
  const parts = fullPath.split(sep).filter(Boolean)
  if (parts.length <= 3) return fullPath
  const prefix = fullPath.startsWith(sep) ? `${sep}${parts[0]}` : parts[0]
  const tail = parts.slice(-2).join(sep)
  const candidate = `${prefix}${sep}…${sep}${tail}`
  if (candidate.length <= maxLen) return candidate
  const shortTail = parts[parts.length - 1]
  return `${prefix}${sep}…${sep}${shortTail}`
}
