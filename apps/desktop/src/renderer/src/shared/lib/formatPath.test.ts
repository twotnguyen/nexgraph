import { describe, expect, it } from 'vitest'
import { shortPath } from './formatPath'

describe('shortPath', () => {
  it('giữ nguyên đường dẫn ngắn hơn ngưỡng', () => {
    expect(shortPath('/Users/demo/app', 52)).toBe('/Users/demo/app')
  })

  it('rút gọn đường dẫn dài có dấu tiếng Việt trên macOS nhưng luôn giữ tên dự án cuối', () => {
    const full = '/private/var/folders/q2/p1t6rgxj5fj32g1dc7dmd49r0000gn/T/ng-smoke-Mb5xIX/Nguồn dự án NexGraph với thư mục dài và có dấu/nexgraph-smoke-Đồ án-abc123'
    const out = shortPath(full, 52)
    expect(out).toBe('/private/…/nexgraph-smoke-Đồ án-abc123')
    expect(out).toContain('nexgraph-smoke-Đồ án-abc123')
  })

  it('rút gọn đường dẫn dài có dấu tiếng Việt trên Windows và giữ ký tự phân cách \\', () => {
    const full = 'C:\\Users\\RUNNER~1\\AppData\\Local\\Temp\\ng-smoke-YLGUpi\\Nguồn dự án NexGraph với thư mục dài và có dấu\\nexgraph-smoke-Đồ án-yyBATS'
    const out = shortPath(full, 52)
    expect(out).toBe('C:\\…\\nexgraph-smoke-Đồ án-yyBATS')
    expect(out).toContain('nexgraph-smoke-Đồ án-yyBATS')
  })
})
