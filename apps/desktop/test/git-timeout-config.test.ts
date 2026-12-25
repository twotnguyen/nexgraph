import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

// MIN-43 M2: timeout dài phải nằm đúng ca git thật chậm trên Windows CI, không áp cả tệp — nếu áp cả tệp thì
// một test chậm bất thường vẫn xanh sau 30 s. Đọc mã nguồn vì không có máy Windows cục bộ.
// [FLAKY-win-27-11]: ngoài push/fetch/pull, ba ca chạy nhiều lệnh git liên tiếp đã quá 5 s trên windows-latest
// (run 45887520956: commit trailer 11,4 s, blame; run 47013208769: status/stage/commit) → cùng timeout riêng.
const source = readFileSync(new URL('./git-repo.test.ts', import.meta.url), 'utf8')

describe('cấu hình timeout test git', () => {
  it('không nới testTimeout cho cả tệp', () => {
    expect(source).not.toMatch(/setConfig\(\{\s*testTimeout/)
  })

  it('ca git chậm trên Windows có timeout riêng 15 s chỉ trên Windows; ca khác giữ mặc định', () => {
    expect(source).toMatch(/const WINDOWS_SLOW_GIT = process\.platform === 'win32' \? \{ timeout: 15_000 \} : \{\}/)
    expect(source).toMatch(/it\('push, fetch và pull dùng kho bare cục bộ', WINDOWS_SLOW_GIT,/)
    const others = [...source.matchAll(/^it\('([^']+)'(, [^,]+)?, async/gm)].filter((m) => m[2] !== undefined)
    expect(others.map((m) => m[1])).toEqual([
      'status chỉ trong thư mục dự án; stage, unstage, commit từng tệp; diff hai phía',
      'commit thêm trailer Co-authored-by từ giá trị người dùng và chặn giá trị có dòng mới',
      'blame theo nội dung trên đĩa: dòng đã commit có tác giả, dòng mới là chưa commit',
      'push, fetch và pull dùng kho bare cục bộ',
      'gitDiffSides không nuốt lỗi ref không tồn tại, thư mục không phải git, thư mục/symlink/EACCES thay cho deleted',
      'gitCommitDiff bắt tệp nhị phân không có byte NUL trước khi giải mã UTF-8 và không nuốt lỗi commit'
    ])
    expect(others.every((m) => m[2] === ', WINDOWS_SLOW_GIT')).toBe(true)
  })
})
