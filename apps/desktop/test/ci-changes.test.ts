import { describe, expect, it } from 'vitest'
import { ALL, classify, unknownFiles } from '../../../tools/ci/changes.mjs'

describe('tools/ci/changes.mjs: chọn phần CI cần chạy theo tệp đổi của PR', () => {
  it('danh sách rỗng hoặc không lấy được danh sách: chạy tất cả (an toàn hơn bỏ sót)', () => {
    expect(classify([])).toEqual(ALL)
    expect(classify(null)).toEqual(ALL)
  })

  it('đổi workflow hoặc script CI: chạy tất cả', () => {
    expect(classify(['.github/workflows/ci.yml'])).toEqual(ALL)
    expect(classify(['tools/ci/changes.mjs', 'docs/a.md'])).toEqual(ALL)
  })

  it('chỉ tài liệu: không test desktop, không đóng gói; engine chỉ chạy nhóm test đọc tài liệu', () => {
    expect(classify(['docs/srs.md', 'README.md', 'engine/README.md'])).toEqual({ engine: 'docs', desktop: false, package: false })
  })

  it('design/database/*.sql và kiem_thu.py là đầu vào của test schema engine: engine chạy đủ', () => {
    expect(classify(['design/database/graph-v7.sql']).engine).toBe('full')
    expect(classify(['design/database/kiem_thu.py'])).toEqual({ engine: 'full', desktop: false, package: false })
  })

  it('ảnh trong docs/ và design/ là đầu vào test desktop (agent-images): chỉ chạy desktop', () => {
    for (const file of [
      'design/logo/nexgraph-dag-logo.webp',
      'docs/release/acceptance/windows-nestjs-index.jpg',
      'docs/release/acceptance/DEMO.PNG',
    ]) {
      expect(classify([file]), file).toEqual({ engine: 'skip', desktop: true, package: false })
    }
  })

  it('tệp dữ liệu/sơ đồ không phải ảnh trong docs/ và design/: không chạy engine hay desktop', () => {
    for (const file of [
      'docs/benchmarks/data/2026-12-nestjs-alpha6.json',
      'design/diagrams/kien-truc.html',
      'design/diagrams/uml.css',
      'design/diagrams/uml.js',
      'docs/benchmarks/data/summary.csv',
    ]) {
      expect(classify([file]), file).toEqual({ engine: 'skip', desktop: false, package: false })
    }
    expect(classify(['docs/benchmarks/2026-12-danh-gia.md', 'docs/benchmarks/data/2026-12-nestjs-alpha6.json']))
      .toEqual({ engine: 'docs', desktop: false, package: false })
  })

  it('chỉ renderer: không chạy test engine, không đóng gói; vẫn test desktop', () => {
    expect(classify(['apps/desktop/src/renderer/src/features/agent/ApprovalCard.tsx']))
      .toEqual({ engine: 'skip', desktop: true, package: false })
  })

  it('main process, preload, contracts: test desktop; đóng gói chỉ tag v*/dispatch', () => {
    expect(classify(['apps/desktop/src/main/features/agent/nex/sidecar.ts'])).toEqual({ engine: 'skip', desktop: true, package: false })
    expect(classify(['apps/desktop/src/preload/index.ts']).package).toBe(false)
    expect(classify(['packages/contracts/src/agent-types.ts']).package).toBe(false)
  })

  it('tệp chuyên về đóng gói: đánh dấu cần đóng gói (chỉ chạy khi tag v*/dispatch)', () => {
    for (const file of ['apps/desktop/electron-builder.yml', 'apps/desktop/nex-runtime.json', 'apps/desktop/whisper-small.json', 'apps/desktop/build/icon.png',
      'apps/desktop/scripts/smoke-packaged.mjs', 'apps/desktop/src/main/app/smoke-desktop.ts']) {
      expect(classify([file]), file).toEqual({ engine: 'skip', desktop: true, package: true })
    }
    expect(classify(['engine/packaging/nexgraph-engine.spec'])).toEqual({ engine: 'skip', desktop: false, package: true })
  })

  it('dependency (lockfile, pyproject): đánh dấu đủ test + cần đóng gói', () => {
    expect(classify(['engine/uv.lock'])).toEqual({ engine: 'full', desktop: true, package: true })
    expect(classify(['engine/pyproject.toml']).package).toBe(true)
    expect(classify(['pnpm-lock.yaml'])).toEqual(ALL)
  })

  it('chỉ test desktop: không đóng gói, không test engine', () => {
    expect(classify(['apps/desktop/test/nex-config.test.ts', 'apps/desktop/src/renderer/src/a.test.tsx']))
      .toEqual({ engine: 'skip', desktop: true, package: false })
  })

  it('package.json của desktop là nguồn version mà test engine đọc: engine chạy đủ', () => {
    expect(classify(['apps/desktop/package.json'])).toMatchObject({ engine: 'full', desktop: true, package: true })
  })

  it('mã engine: chạy đủ engine và desktop (E2E dùng engine thật); không đóng gói ở PR', () => {
    expect(classify(['engine/src/nexgraph_engine/interfaces/mcp/server.py'])).toEqual({ engine: 'full', desktop: true, package: false })
  })

  it('test engine: không đóng gói, không test desktop; trừ fixture mà E2E desktop dùng', () => {
    expect(classify(['engine/tests/interfaces/test_mcp.py'])).toEqual({ engine: 'full', desktop: false, package: false })
    expect(classify(['engine/tests/fixtures/flow_app/app.py'])).toMatchObject({ engine: 'full', desktop: true, package: false })
  })

  it('tệp đi kèm bộ cài (giấy phép) không bị coi là tài liệu', () => {
    for (const file of ['THIRD_PARTY_LICENSES.md', 'NOTICE', 'LICENSE']) expect(classify([file]).package, file).toBe(true)
  })

  it('đường dẫn lạ (thư mục mới, examples/) rơi về chạy đủ', () => {
    expect(classify(['examples/demo/main.dart'])).toEqual(ALL)
    expect(classify(['newdir/x.txt'])).toEqual(ALL)
  })

  it('unknownFiles chỉ nhận tệp không luật nào biết; tên có `\\` không bị đổi thành `/`', () => {
    expect(unknownFiles(['newdir/x.txt', 'docs/a.md', '.github/workflows/ci.yml', 'tools/ci/quick.mjs'])).toEqual(['newdir/x.txt'])
    expect(unknownFiles(['apps\\desktop\\src\\a.ts'])).toEqual(['apps\\desktop\\src\\a.ts'])
    expect(classify(['apps\\desktop\\src\\a.ts'])).toEqual(ALL)
    expect(unknownFiles(null)).toEqual([])
  })

  it('PR nhiều loại tệp lấy hợp của từng loại', () => {
    expect(classify(['docs/a.md', 'apps/desktop/src/renderer/src/a.tsx'])).toEqual({ engine: 'docs', desktop: true, package: false })
  })
})