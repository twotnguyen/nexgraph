import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  PAGE_CSP,
  PINNED_NEX_PAGE_RE,
  discoverGraphPages,
  handlePageRequest,
  registerFallbackPagesDir,
  resolveGraphPage,
  unregisterFallbackPagesDir
} from '../src/main/features/graph-pages/pages'
import {
  DIAGRAM_LIMITS,
  PINNED_NEX_INLINE_SCRIPT,
  PINNED_NEX_PAGE_CSP,
  PINNED_NEX_SCRIPT_HASH,
  compareDiagramWithGraph,
  fallbackPagesDir,
  findDuplicateAttributes,
  formatMermaidErrorOneLine,
  nexDiagramFilename,
  pinNexDiagram,
  sanitizeMermaidSource,
  scanLightDomSecurity,
  scriptSha256Token,
  validateCachedDiagramLayout,
  validateDiagramForAgent,
  validatePinnedDiagramFile
} from '../src/main/features/graph-pages/pin-diagram'
import { LEGACY_PINNED_INLINE_SCRIPT } from '../src/main/features/graph-pages/diagram-validate'
import {
  DIAGRAM_BALANCED_BUDGET,
  SEQUENTIAL_DIAGRAM_KINDS,
  STRUCTURAL_DIAGRAM_KINDS,
  applyDirectEditDraftPreview,
  clearDirectEditDraft,
  directEditModeForKind,
  loadDirectEditDraft,
  planDiagramSuggestion,
  saveDirectEditDraft
} from '../src/main/features/graph-pages/direct-edit'
import { installGraphPagesProtocol } from '../src/main/features/graph-pages/protocol'
import {
  clearDirectEditDraftFromIpc,
  diffDiagramFromIpc,
  loadDirectEditDraftFromIpc,
  planDiagramFromIpc,
  registerGraphPagesIpc,
  saveDirectEditDraftFromIpc
} from '../src/main/features/graph-pages/ipc'
import { registerWorkspaceIpc, type WorkspaceEnginePort } from '../src/main/features/workspace/ipc'
import type { IpcContext } from '../src/main/platform/ipc-context'
import { isWithin, resolveInside } from '../src/main/platform/project-fs'

vi.mock('electron', () => ({
  ipcMain: { on: vi.fn(), handle: vi.fn() },
  webContents: { fromId: () => null },
  BrowserWindow: { fromWebContents: () => null },
  app: { getPath: () => tmpdir(), isPackaged: false, getVersion: () => '0.0.0' }
}))

const tempDirs: string[] = []
const mkTmp = (prefix: string): string => {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

const makeLibsDir = (): string => {
  const dir = mkTmp('ng-pin-libs-')
  writeFileSync(
    join(dir, 'mermaid-11.min.js'),
    readFileSync(new URL('../resources/graph-pages/mermaid-11.min.js', import.meta.url))
  )
  return dir
}

afterEach(() => {
  vi.restoreAllMocks()
  vi.resetModules()
  unregisterFallbackPagesDir('pid-1')
  unregisterFallbackPagesDir('pid-ro')
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!
    rmSync(dir, { recursive: true, force: true })
  }
})

describe('pinNexDiagram & PINNED_NEX_PAGE_RE', () => {
  it('tạo tên tệp khớp PINNED_NEX_PAGE_RE cho tiêu đề Unicode và có hash tất định', async () => {
    const root = mkTmp('ng-pin-root-')
    const dataDir = mkTmp('ng-pin-data-')
    const title = 'Luồng xác thực & Đặt hàng (v2)!'
    const expectedHash = createHash('sha256')
      .update(`${title}\nflowchart LR\n  A[Client] --> B[API]`, 'utf8')
      .digest('hex')
      .slice(0, 8)

    const res = await pinNexDiagram({
      root,
      projectId: 'pid-1',
      dataDir,
      title,
      mermaid: 'flowchart LR\n  A[Client] --> B[API]'
    })

    expect(res.fallbackDirUsed).toBe(false)
    expect(res.title).toBe(title)
    expect(PINNED_NEX_PAGE_RE.test(res.filename)).toBe(true)
    expect(res.filename).toBe(`nex-luong-xac-thuc-dat-hang-v2-${expectedHash}.html`)
    expect(nexDiagramFilename('!!!')).toMatch(PINNED_NEX_PAGE_RE)
    // Cùng tiêu đề nhưng khác nội dung → tệp khác; cùng nội dung → cùng tệp (ghim lại không nhân bản).
    expect(nexDiagramFilename(title, 'graph LR\n  A --> B')).not.toBe(nexDiagramFilename(title, 'graph LR\n  A --> C'))
    expect(nexDiagramFilename(title, 'graph LR\n  A --> B')).toBe(nexDiagramFilename(title, 'graph LR\n  A --> B'))

    const html = readFileSync(join(root, '.nexgraph', res.filename), 'utf8')
    expect(html).toContain(PINNED_NEX_PAGE_CSP)
    const scriptSrc = PINNED_NEX_PAGE_CSP.split(';').find((d) => d.trim().startsWith('script-src')) ?? ''
    expect(scriptSrc).not.toContain("'unsafe-inline'")
    expect(PINNED_NEX_PAGE_CSP).toContain(`script-src 'self' ${PINNED_NEX_SCRIPT_HASH}`)
    expect(PINNED_NEX_PAGE_CSP).toContain("script-src-attr 'none'")
    expect(PINNED_NEX_PAGE_CSP).toContain("connect-src 'none'")
    const inlineScriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html)
    expect(inlineScriptMatch?.[1]).toBe(PINNED_NEX_INLINE_SCRIPT)
    expect(scriptSha256Token(inlineScriptMatch![1])).toBe(PINNED_NEX_SCRIPT_HASH)
    expect(html).toContain('src="/_libs/mermaid-11.min.js"')
    expect(html).toContain("securityLevel: 'strict'")
    expect(html).toContain('htmlLabels: false')
    expect(html).toContain('maxEdges: 500')
    expect(html).toContain('maxTextSize: 50000')
    expect(html).toContain('data-node-ids="[&quot;A&quot;,&quot;B&quot;]"')
    expect(html).toContain('<pre class="mermaid">flowchart LR')
    expect(PINNED_NEX_INLINE_SCRIPT).toContain('window.nexgraphPage.openNode')
    expect(PINNED_NEX_INLINE_SCRIPT).toContain('data-node-id')
    expect(PINNED_NEX_INLINE_SCRIPT).toContain('(?:mermaid-\\d+-)?')
    expect(html).not.toMatch(/https?:\/\//i)
  })

  it('PINNED_NEX_INLINE_SCRIPT nhận diện id Mermaid 11 có tiền tố mermaid-<digits>-flowchart-<id>-<n> theo allowlist', async () => {
    const { runInNewContext } = await import('node:vm')
    const makeNodeEl = (idAttr: string) => {
      const attrs = new Map<string, string>([['id', idAttr]])
      return {
        style: {} as Record<string, string>,
        getAttribute: (k: string) => attrs.get(k) ?? null,
        setAttribute: (k: string, v: string) => {
          attrs.set(k, v)
        },
        closest: () => undefined as unknown
      }
    }

    const allowedNode = makeNodeEl('mermaid-1798083773885-flowchart-A-0')
    allowedNode.closest = () => allowedNode
    const unlistedNode = makeNodeEl('mermaid-1798083773885-flowchart-SECRET-1')
    unlistedNode.closest = () => unlistedNode

    let clickHandler: ((ev: { target: unknown }) => void) | undefined
    const openNode = vi.fn()
    const card = {
      getAttribute: (k: string) => (k === 'data-node-ids' ? JSON.stringify(['A', 'B']) : null)
    }

    const sandbox = {
      mermaid: {
        initialize: vi.fn(),
        run: vi.fn(() => Promise.resolve())
      },
      document: {
        querySelector: (sel: string) => (sel === '.nx-diagram-card' ? card : null),
        querySelectorAll: () => [allowedNode, unlistedNode],
        addEventListener: (ev: string, fn: (ev: { target: unknown }) => void) => {
          if (ev === 'click') clickHandler = fn
        }
      },
      window: {
        nexgraphPage: { openNode }
      }
    }

    runInNewContext(PINNED_NEX_INLINE_SCRIPT, sandbox)
    await Promise.resolve()

    expect(allowedNode.getAttribute('data-node-id')).toBe('A')
    expect(allowedNode.style.cursor).toBe('pointer')
    expect(unlistedNode.getAttribute('data-node-id')).toBeNull()

    clickHandler!({ target: allowedNode })
    expect(openNode).toHaveBeenCalledTimes(1)
    expect(openNode).toHaveBeenCalledWith('A')

    openNode.mockClear()
    clickHandler!({ target: unlistedNode })
    expect(openNode).not.toHaveBeenCalled()
  })

  it('bỏ qua hạn chế pages.json restricted:true chỉ cho PINNED_NEX_PAGE_RE, vẫn chặn HTML tuỳ ý', async () => {
    const root = mkTmp('ng-pin-restricted-')
    const dataDir = mkTmp('ng-pin-data-')
    const dir = join(root, '.nexgraph')
    const generation = 'a'.repeat(32)
    const genDir = join(dir, '.pages', generation)
    mkdirSync(genDir, { recursive: true })
    writeFileSync(join(genDir, 'graph.html'), '<html><head></head><body>graph</body></html>')
    writeFileSync(join(genDir, 'GRAPH_TREE.html'), '<html><body>tree</body></html>')
    writeFileSync(join(genDir, 'demo-callflow.html'), '<html><body>flow</body></html>')
    writeFileSync(join(genDir, 'graph.json'), '{"nodes":[]}')
    writeFileSync(
      join(dir, 'pages.json'),
      JSON.stringify({
        version: 1,
        generation,
        files: ['graph.html', 'GRAPH_TREE.html', 'demo-callflow.html', 'graph.json'],
        stale: false
      })
    )
    // Tệp HTML tuỳ ý ngoài manifest vẫn phải bị chặn.
    writeFileSync(join(dir, 'arbitrary.html'), '<html><body>should not serve</body></html>')

    const pinned = await pinNexDiagram({
      root,
      projectId: 'pid-1',
      dataDir,
      title: 'Sơ đồ kiến trúc',
      mermaid: 'graph TD\n  UI --> Engine'
    })

    expect(await resolveGraphPage(root, 'arbitrary.html')).toBeNull()
    expect(await resolveGraphPage(root, 'nex-missing.html')).toBeNull()

    const resolved = await resolveGraphPage(root, pinned.filename)
    expect(resolved).toBe(await realpath(join(dir, pinned.filename)))

    const status = await discoverGraphPages(root)
    expect(status.nexDiagrams).toEqual([pinned.filename])
    expect(status.graph).toBe(true)

    const res = await handlePageRequest(`nxpage://pid-1/${pinned.filename}`, {
      roots: new Map([['pid-1', root]]),
      libsDir: makeLibsDir()
    })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-security-policy')).toBe(PINNED_NEX_PAGE_CSP)
    const headerScriptSrc = (res.headers.get('content-security-policy') ?? '')
      .split(';')
      .find((d) => d.trim().startsWith('script-src')) ?? ''
    expect(headerScriptSrc).not.toContain("'unsafe-inline'")
    const served = await res.text()
    expect(served).toContain('/_libs/mermaid-11.min.js')
    expect(served).toContain("securityLevel: 'strict'")
    expect(served).not.toMatch(/https?:\/\//i)

    const blockedRes = await handlePageRequest('nxpage://pid-1/arbitrary.html', {
      roots: new Map([['pid-1', root]]),
      libsDir: makeLibsDir()
    })
    expect(blockedRes.status).toBe(404)
  })

  it('lọc sạch <script>, <iframe>, on*=, javascript: và http(s):// trong Mermaid', async () => {
    const root = mkTmp('ng-pin-xss-')
    const dataDir = mkTmp('ng-pin-data-')
    const dirtyMermaid = [
      'graph TD',
      '  A["<script>alert(1)</script><scr<script>ipt>xss()</script>"] --> B["<iframe src=https://evil.com/x></iframe>"]',
      '  B --> C["onload=alert(1) onclick=\'steal()\'"]',
      '  click A "javascript:alert(2)"',
      '  click B "https://evil.example/phish?a=1"',
      '  click C "http://127.0.0.1:8080/leak"'
    ].join('\n')

    const sanitized = sanitizeMermaidSource(dirtyMermaid)
    expect(sanitized.toLowerCase()).not.toContain('<script')
    expect(sanitized.toLowerCase()).not.toContain('<iframe')
    expect(sanitized.toLowerCase()).not.toContain('onload=')
    expect(sanitized.toLowerCase()).not.toContain('onclick=')
    expect(sanitized.toLowerCase()).not.toContain('javascript:')
    expect(sanitized.toLowerCase()).not.toContain('http://')
    expect(sanitized.toLowerCase()).not.toContain('https://')

    const pinned = await pinNexDiagram({
      root,
      projectId: 'pid-1',
      dataDir,
      title: 'XSS Check',
      mermaid: dirtyMermaid
    })
    const html = readFileSync(join(root, '.nexgraph', pinned.filename), 'utf8')
    expect(html).not.toContain('alert(1)')
    expect(html).not.toContain('evil.com')
    expect(html).not.toContain('javascript:')
    expect(html).not.toMatch(/https?:\/\//i)
    expect(html).not.toMatch(/\bon(?:load|click)\s*=/i)
    expect(html).toContain('<pre class="mermaid">')

    expect(() => sanitizeMermaidSource('   <script>alert(1)</script>   ')).toThrow()
  })

  it('rơi an toàn về <dataDir>/pages/<projectId> khi .nexgraph không ghi được và phục vụ qua nxpage://', async () => {
    const root = mkTmp('ng-pin-ro-root-')
    const dataDir = mkTmp('ng-pin-ro-data-')
    // Đặt tệp thường trùng tên `.nexgraph` để mkdir/write vào `<root>/.nexgraph` không khả dụng đa nền tảng.
    writeFileSync(join(root, '.nexgraph'), 'read-only-blocker')

    const res = await pinNexDiagram({
      root,
      projectId: 'pid-ro',
      dataDir,
      title: 'Fallback Diagram',
      mermaid: 'sequenceDiagram\n  User->>API: GET /health'
    })

    expect(res.fallbackDirUsed).toBe(true)
    expect(PINNED_NEX_PAGE_RE.test(res.filename)).toBe(true)

    const fallbackDir = fallbackPagesDir(dataDir, 'pid-ro')
    const written = readFileSync(join(fallbackDir, res.filename), 'utf8')
    expect(written).toContain('sequenceDiagram')

    const status = await discoverGraphPages(root, fallbackDir)
    expect(status.nexDiagrams).toEqual([res.filename])

    const resolved = await resolveGraphPage(root, res.filename, fallbackDir)
    expect(resolved).toBe(await realpath(join(fallbackDir, res.filename)))

    registerFallbackPagesDir('pid-ro', fallbackDir)
    const served = await handlePageRequest(`nxpage://pid-ro/${res.filename}`, {
      roots: new Map([['pid-ro', root]]),
      libsDir: makeLibsDir()
    })
    expect(served.status).toBe(200)
    expect(await served.text()).toContain('sequenceDiagram')
  })

  it('rơi về app_dir khi ghi <root>/.nexgraph gặp EACCES/EROFS', async () => {
    const root = mkTmp('ng-pin-eacces-root-')
    const dataDir = mkTmp('ng-pin-eacces-data-')
    // macOS: tmpdir `/var/...` là symlink tới `/private/var/...`; mã thật gọi realpath trước mkdir.
    const realRoot = realpathSync(root)
    const eacces = Object.assign(new Error('permission denied'), { code: 'EACCES' })

    vi.doMock('node:fs/promises', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs/promises')>()
      return {
        ...actual,
        mkdir: async (target: Parameters<typeof actual.mkdir>[0], opts?: Parameters<typeof actual.mkdir>[1]) => {
          if (typeof target === 'string' && (target.startsWith(root) || target.startsWith(realRoot))) throw eacces
          return actual.mkdir(target, opts)
        }
      }
    })

    const { pinNexDiagram: pinWithEacces, fallbackPagesDir: fbDir } = await import(
      '../src/main/features/graph-pages/pin-diagram'
    )
    const result = await pinWithEacces({
      root,
      projectId: 'pid-ro',
      dataDir,
      title: 'Readonly Repo',
      mermaid: 'graph LR\n  A --> B'
    })
    expect(result.fallbackDirUsed).toBe(true)
    expect(readFileSync(join(fbDir(dataDir, 'pid-ro'), result.filename), 'utf8')).toContain('A --&gt; B')
  })

  it('chặn traversal, path ngoài root và symlink (cả thật lẫn mô phỏng lstat)', async () => {
    const root = mkTmp('ng-pin-sec-root-')
    const outside = mkTmp('ng-pin-sec-out-')
    const dataDir = mkTmp('ng-pin-sec-data-')
    mkdirSync(join(root, '.nexgraph'), { recursive: true })
    writeFileSync(join(outside, 'nex-leak.html'), '<html>outside</html>')
    writeFileSync(join(root, 'secret.txt'), 'secret')

    // Chặn traversal và ngoài dự án không phụ thuộc quyền tạo symlink của Windows.
    for (const bad of ['../nex-leak.html', '..\\nex-leak.html', 'sub/nex-leak.html', 'C:\\nex-leak.html', 'nex-a.html\0.png']) {
      await expect(resolveGraphPage(root, bad)).resolves.toBeNull()
    }
    expect(() => resolveInside(root, '../secret.txt')).toThrow()
    expect(isWithin(root, join(root, '..', 'outside'))).toBe(false)
    await expect(
      pinNexDiagram({ root, projectId: '../escape', dataDir, title: 'bad', mermaid: 'graph TD\nA-->B' })
    ).rejects.toMatchObject({ code: 'bad_param' })

    const opts = { roots: new Map([['pid-1', root]]), libsDir: makeLibsDir() }
    expect((await handlePageRequest('nxpage://pid-1/..%2Fnex-leak.html', opts)).status).toBe(403)
    expect((await handlePageRequest('nxpage://pid-1/..%5Cnex-leak.html', opts)).status).toBe(403)
    expect((await handlePageRequest('nxpage://pid-unknown/nex-a.html', opts)).status).toBe(403)

    // Thử symlink thật nếu OS cho phép (macOS/Linux hoặc Windows có Developer Mode).
    let symlinkCreated = false
    try {
      symlinkSync(join(outside, 'nex-leak.html'), join(root, '.nexgraph', 'nex-symlink.html'))
      symlinkCreated = true
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EPERM') throw err
    }
    if (symlinkCreated) {
      expect(await resolveGraphPage(root, 'nex-symlink.html')).toBeNull()
      const discovered = await discoverGraphPages(root)
      expect(discovered.nexDiagrams ?? []).not.toContain('nex-symlink.html')
    }

    // Luôn kiểm nhánh lstat phát hiện symlink (chạy ổn định trên Windows không cần quyền symlink).
    writeFileSync(join(root, '.nexgraph', 'nex-fake-link.html'), '<html>fake</html>')
    vi.doMock('node:fs/promises', async (importOriginal) => {
      const actual = await importOriginal<typeof import('node:fs/promises')>()
      return {
        ...actual,
        lstat: async (target: Parameters<typeof actual.lstat>[0]) => {
          const st = await actual.lstat(target)
          if (typeof target === 'string' && target.endsWith('nex-fake-link.html')) {
            return Object.assign(Object.create(Object.getPrototypeOf(st)), st, {
              isSymbolicLink: () => true,
              isFile: () => false
            })
          }
          return st
        }
      }
    })
    const mockedPages = await import('../src/main/features/graph-pages/pages')
    await expect(mockedPages.resolveGraphPage(root, 'nex-fake-link.html')).resolves.toBeNull()
    const mockedStatus = await mockedPages.discoverGraphPages(root)
    expect(mockedStatus.nexDiagrams ?? []).not.toContain('nex-fake-link.html')
  })

  it('registerGraphPagesIpc nối graph-pages:pin-diagram và graph-pages:status với fallbackDir', async () => {
    const root = mkTmp('ng-ipc-gp-root-')
    const dataDir = mkTmp('ng-ipc-gp-data-')
    writeFileSync(join(root, '.nexgraph'), 'blocker')

    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>()
    const ctx = {
      dataDir,
      api: () => ({}) as never,
      rootOf: async () => root,
      onTrusted: (ch: string, fn: (...args: unknown[]) => Promise<unknown>) => {
        handlers.set(ch, fn)
      },
      onProjectRemove: () => {}
    } as unknown as IpcContext

    registerGraphPagesIpc(ctx, '/tmp/preload')
    expect(handlers.has('graph-pages:status')).toBe(true)
    expect(handlers.has('graph-pages:pin-diagram')).toBe(true)

    const pinned = (await handlers.get('graph-pages:pin-diagram')!('pid-1', {
      title: 'IPC Diagram',
      mermaid: 'graph TD\n  A --> B'
    })) as { filename: string; fallbackDirUsed: boolean }
    expect(pinned.fallbackDirUsed).toBe(true)
    expect(PINNED_NEX_PAGE_RE.test(pinned.filename)).toBe(true)

    const status = (await handlers.get('graph-pages:status')!('pid-1')) as { nexDiagrams?: string[] }
    expect(status.nexDiagrams).toEqual([pinned.filename])
  })
})

describe('registerWorkspaceIpc', () => {
  it('đăng ký đủ 5 kênh onTrusted, chuyển tiếp hợp lệ và kiểm tra đầu vào chặt', async () => {
    const handlers = new Map<string, (...args: unknown[]) => Promise<unknown>>()
    const ctx = {
      onTrusted: (ch: string, fn: (...args: unknown[]) => Promise<unknown>) => {
        handlers.set(ch, fn)
      }
    } as unknown as IpcContext

    const engine: WorkspaceEnginePort = {
      getTabPrefs: vi.fn(async () => ({ items: [{ id: 'overview', pinned: true, hidden: false, order: 0 }] })),
      saveTabPrefs: vi.fn(async (_pid, items) => ({ items })),
      listPins: vi.fn(async () => ({ items: [] })),
      pinReport: vi.fn(async (pid, input) => ({
        id: 1,
        project_id: pid,
        ...input,
        created_at: 123456
      })),
      unpinReport: vi.fn(async (_pid, pinId) => ({ deleted: true as const, id: pinId }))
    }

    registerWorkspaceIpc(ctx, () => engine)
    expect([...handlers.keys()].sort()).toEqual([
      'report:pin',
      'report:pins',
      'report:unpin',
      'workspace:save-tab-prefs',
      'workspace:tab-prefs'
    ])

    await expect(handlers.get('workspace:tab-prefs')!('__default__')).resolves.toEqual({
      items: [{ id: 'overview', pinned: true, hidden: false, order: 0 }]
    })
    await expect(
      handlers.get('workspace:save-tab-prefs')!('pid-1', [{ id: 'overview', pinned: true, hidden: false, order: 0 }])
    ).resolves.toEqual({
      items: [{ id: 'overview', pinned: true, hidden: false, order: 0 }]
    })
    await expect(
      handlers.get('report:pin')!('pid-1', {
        view_id: 'overview',
        title: '  Tóm tắt dự án  ',
        kind: 'summary',
        data: { files: 12 }
      })
    ).resolves.toMatchObject({ id: 1, view_id: 'overview', title: 'Tóm tắt dự án', kind: 'summary' })
    await expect(handlers.get('report:unpin')!('pid-1', 1)).resolves.toEqual({ deleted: true, id: 1 })

    // Các trường hợp đầu vào không hợp lệ phải bị từ chối bằng UserError('bad_param').
    await expect(handlers.get('workspace:tab-prefs')!('../bad')).rejects.toMatchObject({ code: 'bad_param' })
    await expect(
      handlers.get('workspace:save-tab-prefs')!('pid-1', [{ id: 'overview', pinned: false, hidden: true, order: 0 }])
    ).rejects.toMatchObject({ code: 'bad_param' })
    await expect(
      handlers.get('workspace:save-tab-prefs')!('pid-1', [
        { id: 'overview', pinned: false, hidden: false, order: 0 },
        { id: 'overview', pinned: true, hidden: false, order: 1 }
      ])
    ).rejects.toMatchObject({ code: 'bad_param' })
    await expect(
      handlers.get('report:pin')!('pid-1', { view_id: 'bad id!', title: 'ok', kind: 'summary', data: {} })
    ).rejects.toMatchObject({ code: 'bad_param' })
    await expect(
      handlers.get('report:pin')!('pid-1', { view_id: 'overview', title: '   ', kind: 'summary', data: {} })
    ).rejects.toMatchObject({ code: 'bad_param' })
    await expect(
      handlers.get('report:pin')!('pid-1', { view_id: 'overview', title: 'ok', kind: 'unknown', data: {} })
    ).rejects.toMatchObject({ code: 'bad_param' })
    await expect(handlers.get('report:unpin')!('pid-1', 0)).rejects.toMatchObject({ code: 'bad_param' })
    await expect(handlers.get('report:unpin')!('pid-1', 1.5)).rejects.toMatchObject({ code: 'bad_param' })
  })
})

describe('G019 · Hardening CSP, tương thích trang cũ, layout bounds & @diagram.validate', () => {
  it('giữ nguyên trang ghim cũ trên đĩa: bản tương thích phục vụ với SHA-256 CSP, bản lỗi không bị ghi đè', async () => {
    const root = mkTmp('ng-legacy-pin-')
    const dir = join(root, '.nexgraph')
    mkdirSync(dir, { recursive: true })

    const legacyGood = [
      '<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8">',
      `<meta http-equiv="Content-Security-Policy" content="${PAGE_CSP}">`,
      '<title>Legacy Good</title><script src="/_libs/mermaid-11.min.js"></script></head>',
      `<body><main class="nx-diagram-card"><pre class="mermaid">graph TD\n  A --&gt; B</pre></main>`,
      `<script>${LEGACY_PINNED_INLINE_SCRIPT}</script></body></html>`
    ].join('')
    const legacyBad = [
      '<!DOCTYPE html><html><head><title>Legacy Bad</title>',
      '<script src="https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js"></script></head>',
      '<body><pre class="mermaid">graph TD\n  A --> B</pre><script>alert(1)</script></body></html>'
    ].join('')

    writeFileSync(join(dir, 'nex-legacy-good-1234abcd.html'), legacyGood, 'utf8')
    writeFileSync(join(dir, 'nex-legacy-bad-1234abcd.html'), legacyBad, 'utf8')

    const opts = { roots: new Map([['pid-1', root]]), libsDir: makeLibsDir() }
    const goodRes = await handlePageRequest('nxpage://pid-1/nex-legacy-good-1234abcd.html', opts)
    expect(goodRes.status).toBe(200)
    expect(goodRes.headers.get('x-nx-diagram-status')).toBe('legacy-compatible')
    const goodCsp = goodRes.headers.get('content-security-policy') ?? ''
    expect(goodCsp).toContain(scriptSha256Token(LEGACY_PINNED_INLINE_SCRIPT))
    expect(goodCsp.split(';').find((d) => d.trim().startsWith('script-src'))).not.toContain("'unsafe-inline'")
    expect(readFileSync(join(dir, 'nex-legacy-good-1234abcd.html'), 'utf8')).toBe(legacyGood)

    const badRes = await handlePageRequest('nxpage://pid-1/nex-legacy-bad-1234abcd.html', opts)
    expect(badRes.status).toBe(200)
    expect(badRes.headers.get('x-nx-diagram-status')).toBe('incompatible')
    const badBody = await badRes.text()
    expect(badBody).not.toContain('alert(1)')
    expect(badBody).not.toMatch(/https?:\/\//i)
    // Tệp cũ không tương thích được giữ nguyên trên đĩa (không tự ghi đè hàng loạt).
    expect(readFileSync(join(dir, 'nex-legacy-bad-1234abcd.html'), 'utf8')).toBe(legacyBad)
  })

  it('kiểm giới hạn maxSourceLength / maxEdges, layout cache và @diagram.validate (1 dòng, không HTML thô)', () => {
    expect(() => sanitizeMermaidSource('flowchart TD\n' + 'A'.repeat(DIAGRAM_LIMITS.maxSourceLength))).toThrow()
    const tooManyEdges = 'flowchart TD\n' + Array.from({ length: DIAGRAM_LIMITS.maxEdges + 1 }, (_, i) => `  N${i} --> M${i}`).join('\n')
    expect(() => sanitizeMermaidSource(tooManyEdges)).toThrow()

    const badClick = validateDiagramForAgent({
      source: 'flowchart TD\n  A[<b>Label</b>] --> B\n  click C "src/secret.ts"',
      allowedNodeIds: ['A', 'B']
    })
    expect(badClick.valid).toBe(false)
    expect(badClick.shortMessage).toContain('3:')
    expect(badClick.shortMessage).not.toContain('\n')
    expect(badClick.shortMessage).not.toContain('<b>')
    expect(badClick.allowedLocation).toBe('line 3:9')

    const okDiag = validateDiagramForAgent({
      source: 'flowchart TD\n  A[Label text] --> B\n  click A',
      allowedNodeIds: ['A', 'B']
    })
    expect(okDiag.valid).toBe(true)
    expect(okDiag.edgeCount).toBe(1)

    const formatted = formatMermaidErrorOneLine(new Error('<b>Parse error</b> on line 4, column 7\nExpected EOF'))
    expect(formatted.line).toBe(4)
    expect(formatted.column).toBe(7)
    expect(formatted.shortMessage).not.toContain('<b>')
    expect(formatted.shortMessage).not.toContain('\n')
    expect(formatted.shortMessage).toContain('4:7')

    expect(
      validateCachedDiagramLayout(
        { width: 800, height: 600, nodes: [{ id: 'A', x: 10, y: 20, width: 100, height: 40 }], edges: [{ from: 'A', to: 'A' }] },
        new Set(['A'])
      )
    ).not.toBeNull()
    expect(
      validateCachedDiagramLayout(
        { width: 800, height: 600, nodes: [{ id: 'A', x: Number.NaN, y: 20, width: 100, height: 40 }] },
        new Set(['A'])
      )
    ).toBeNull()
    expect(
      validateCachedDiagramLayout(
        { width: 800, height: 600, nodes: [{ id: 'B', x: 10, y: 20, width: 100, height: 40 }] },
        new Set(['A'])
      )
    ).toBeNull()
  })

  it('protocol offline chặn và đếm 0 request mạng ngoài cho trang ghim', async () => {
    const root = mkTmp('ng-offline-pin-')
    const dataDir = mkTmp('ng-offline-pin-data-')
    const pinned = await pinNexDiagram({
      root,
      projectId: 'pid-1',
      dataDir,
      title: 'Offline Diagram',
      mermaid: 'flowchart TD\n  A --> B'
    })

    const handlers = new Map<string, (req: Request) => Promise<Response> | Response>()
    let beforeCb: ((details: { url: string }, done: (r: { cancel?: boolean }) => void) => void) | undefined
    const blockedUrls: string[] = []
    const ses = {
      protocol: { handle: (scheme: string, fn: (req: Request) => Promise<Response> | Response) => { handlers.set(scheme, fn) } },
      webRequest: { onBeforeRequest: (cb: typeof beforeCb) => { beforeCb = cb } },
      setPermissionRequestHandler: () => {},
      setPermissionCheckHandler: () => {},
      on: () => {}
    }

    installGraphPagesProtocol(ses, {
      roots: new Map([['pid-1', root]]),
      libsDir: makeLibsDir(),
      onBlockedExternalRequest: (u) => blockedUrls.push(u)
    })

    const pageRes = await handlers.get('nxpage')!(new Request(`nxpage://pid-1/${pinned.filename}`))
    expect(pageRes.status).toBe(200)
    const html = await pageRes.text()
    expect(html).not.toMatch(/https?:\/\//i)
    expect(blockedUrls).toEqual([])

    let decision: { cancel?: boolean } = {}
    beforeCb!({ url: `nxpage://pid-1/${pinned.filename}` }, (r) => { decision = r })
    expect(decision).toEqual({})
    expect(blockedUrls).toEqual([])

    beforeCb!({ url: 'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js' }, (r) => { decision = r })
    expect(decision).toEqual({ cancel: true })
    expect(blockedUrls).toHaveLength(1)
  })
})

describe('G031 I03 · Light-DOM, Parser Mismatch & Đối sánh 4 định dạng', () => {
  it('chặn <template shadowrootmode>, CSS url()/@import/image-set(), thuộc tính trùng tên, script/iframe/on*/javascript:', () => {
    const lightDomSamples = [
      'flowchart TD\n  A["<template shadowrootmode=open>evil</template>"] --> B',
      'flowchart TD\n  A --> B\n  style A fill:url(#leak)',
      'flowchart TD\n  A["@import \'evil.css\';"] --> B',
      'flowchart TD\n  A["background: image-set(url(a.png) 1x)"] --> B',
      'flowchart TD\n  A["<g id=\'safe\' id=\'evil\'>X</g>"] --> B',
      'flowchart TD\n  A["<a href=\'ok\' href=\'javascript:alert(1)\'>X</a>"] --> B',
      'flowchart TD\n  A["<script>alert(1)</script>"] --> B',
      'flowchart TD\n  A["<iframe src=x></iframe>"] --> B',
      'flowchart TD\n  A["<div onclick=alert(1)>x</div>"] --> B'
    ]
    for (const sample of lightDomSamples) {
      const res = validateDiagramForAgent({ source: sample })
      expect(res.valid, sample).toBe(false)
      expect((res.lightDomViolations?.length ?? 0) + (res.duplicateAttributes?.length ?? 0)).toBeGreaterThan(0)
    }

    expect(findDuplicateAttributes('<g data-id="a" data-id="b"></g>')).toEqual(['g:data-id'])
    expect(scanLightDomSecurity('<template shadowrootmode="open"></template>')).toContain('template_shadowrootmode')
    expect(scanLightDomSecurity('style="background: u/*x*/rl(a.png)"')).toContain('css_url')
    expect(scanLightDomSecurity('@import "a.css";')).toContain('css_import')
    expect(scanLightDomSecurity('background: -webkit-image-set(a 1x)')).toContain('css_image_set')

    const sanitized = sanitizeMermaidSource(
      'flowchart TD\n  A["<template shadowrootmode=open>bad</template><g id=\'1\' id=\'2\'>ok</g> url(x) @import y; image-set(z)"] --> B'
    )
    expect(sanitized.toLowerCase()).not.toContain('shadowrootmode')
    expect(sanitized.toLowerCase()).not.toContain('url(')
    expect(sanitized.toLowerCase()).not.toContain('@import')
    expect(sanitized.toLowerCase()).not.toContain('image-set(')
    expect(findDuplicateAttributes(sanitized)).toEqual([])
    expect(() => sanitizeMermaidSource('<template shadowrootmode="open">only</template>')).toThrow()

    const pinnedHtmlBad = [
      '<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8">',
      `<meta http-equiv="Content-Security-Policy" content="${PINNED_NEX_PAGE_CSP}">`,
      '<title>Bad</title><script src="/_libs/mermaid-11.min.js"></script>',
      '<style>body{background:url(a.png)}</style></head>',
      '<body><pre class="mermaid">flowchart TD\n  A --> B</pre>',
      `<script>${PINNED_NEX_INLINE_SCRIPT}</script></body></html>`
    ].join('')
    expect(validatePinnedDiagramFile(pinnedHtmlBad, { currentInlineScript: PINNED_NEX_INLINE_SCRIPT }).compatible).toBe(false)

    const pinnedHtmlDupAttr = [
      '<!DOCTYPE html><html lang="vi"><head><meta charset="utf-8">',
      `<meta http-equiv="Content-Security-Policy" content="${PINNED_NEX_PAGE_CSP}">`,
      '<title>Dup</title><script src="/_libs/mermaid-11.min.js"></script></head>',
      '<body><main class="nx-diagram-card" class="evil"><pre class="mermaid">flowchart TD\n  A --> B</pre></main>',
      `<script>${PINNED_NEX_INLINE_SCRIPT}</script></body></html>`
    ].join('')
    expect(validatePinnedDiagramFile(pinnedHtmlDupAttr, { currentInlineScript: PINNED_NEX_INLINE_SCRIPT }).compatible).toBe(false)
  })

  it('test_diagram_diff_matches_direction: đối sánh 4 định dạng (Mermaid, draw.io, Excalidraw, SVG) đạt {match:1,reversed:1,ambiguous:1}', () => {
    const graphNodes = [
      { id: 'A', label: 'A', file: 'src/a.ts', line: 10 },
      { id: 'B', label: 'B', file: 'src/b.ts', line: 20 },
      { id: 'C', label: 'C', file: 'src/c.ts', line: 30 },
      { id: 'D', label: 'B', file: 'src/d.ts', line: 40 }
    ]
    const graphEdges = [
      { from: 'A', to: 'B', file: 'src/a.ts', line: 12 },
      { from: 'B', to: 'C', file: 'src/b.ts', line: 24 }
    ]

    const mermaidInput = [
      'flowchart LR',
      '  A --> B',
      '  C --> B',
      '  orphan["B"]'
    ].join('\n')

    const drawioInput = [
      '<mxGraphModel><root>',
      '  <mxCell id="0"/>',
      '  <mxCell id="1" parent="0"/>',
      '  <mxCell id="A" value="A" vertex="1" parent="1"/>',
      '  <mxCell id="B" value="B" vertex="1" parent="1"/>',
      '  <mxCell id="C" value="C" vertex="1" parent="1"/>',
      '  <mxCell id="orphan" value="B" vertex="1" parent="1"/>',
      '  <mxCell id="e1" edge="1" source="A" target="B" parent="1"/>',
      '  <mxCell id="e2" edge="1" source="C" target="B" parent="1"/>',
      '</root></mxGraphModel>'
    ].join('\n')

    const excalidrawInput = JSON.stringify({
      type: 'excalidraw',
      elements: [
        { id: 'A', type: 'rectangle', label: 'A' },
        { id: 'B', type: 'rectangle', label: 'B' },
        { id: 'C', type: 'rectangle', label: 'C' },
        { id: 'orphan', type: 'rectangle', label: 'B' },
        { id: 'e1', type: 'arrow', startBinding: { elementId: 'A' }, endBinding: { elementId: 'B' } },
        { id: 'e2', type: 'arrow', startBinding: { elementId: 'C' }, endBinding: { elementId: 'B' } }
      ]
    })

    const svgInput = [
      '<svg xmlns="http://www.w3.org/2000/svg" width="300" height="120">',
      '  <g id="A"><text>A</text></g>',
      '  <g id="B"><text>B</text></g>',
      '  <g id="C"><text>C</text></g>',
      '  <g id="orphan"><text>B</text></g>',
      '  <path data-from="A" data-to="B" />',
      '  <path data-from="C" data-to="B" />',
      '</svg>'
    ].join('\n')

    const samples = [
      { format: 'mermaid' as const, content: mermaidInput },
      { format: 'drawio' as const, content: drawioInput },
      { format: 'excalidraw' as const, content: excalidrawInput },
      { format: 'svg' as const, content: svgInput }
    ]

    for (const s of samples) {
      const diff = compareDiagramWithGraph({
        format: s.format,
        content: s.content,
        revision: 'rev-1',
        graphNodes,
        graphEdges
      })
      expect(diff.security_blocked, s.format).toBeUndefined()
      expect(diff.summary, s.format).toEqual({
        match: 1,
        reversed: 1,
        missing: 0,
        extra: 0,
        ambiguous: 1
      })
      // Cặp đảo hướng B->C vs C->B chỉ hiện 1 phát hiện kèm bằng chứng.
      const reversedItems = diff.items.filter((it) => it.status === 'reversed')
      expect(reversedItems).toHaveLength(1)
      expect(reversedItems[0]).toMatchObject({
        diagram_source: 'C',
        diagram_target: 'B',
        graph_source_id: 'B',
        graph_target_id: 'C',
        evidence_file: 'src/b.ts',
        evidence_line: 24
      })
      // Nút mơ hồ giữ 2 ứng viên, không tự nối theo text.
      const ambiguousItems = diff.items.filter((it) => it.status === 'ambiguous_node')
      expect(ambiguousItems).toHaveLength(1)
      expect(ambiguousItems[0].candidate_node_ids).toEqual(['B', 'D'])
    }

    // Đổi nhãn không nối nhầm vào nút mơ hồ; chỉ khi gắn manualBindings mới phân giải.
    const renamed = compareDiagramWithGraph({
      format: 'mermaid',
      content: 'flowchart LR\n  A --> B\n  C --> B\n  orphan["B_renamed"]',
      graphNodes,
      graphEdges
    })
    expect(renamed.summary.ambiguous).toBe(0)
    expect(renamed.items.some((it) => it.graph_source_id === 'D')).toBe(false)

    // Chặn Light-DOM trên SVG/draw.io.
    const blockedSvg = compareDiagramWithGraph({
      format: 'svg',
      content: '<svg xmlns="http://www.w3.org/2000/svg"><template shadowrootmode="open"></template></svg>',
      graphNodes,
      graphEdges
    })
    expect(blockedSvg.security_blocked).toBe(true)
    expect(blockedSvg.security_violations).toContain('template_shadowrootmode')
  })
})

describe('G031 I02 · @diagram.plan (<=9 nút / <=12 cạnh) & Direct Edit .patch.json', () => {
  it('tạo IR tất định trong ngân sách 9 nút / 12 cạnh, loại cạnh thiếu nguồn chứng cứ', () => {
    const nodes = Array.from({ length: 12 }, (_, idx) => ({
      id: `N${String(idx + 1).padStart(2, '0')}`,
      label: `Node ${idx + 1}`,
      file: `src/n${idx + 1}.ts`,
      line: idx + 1
    }))
    const edges = [
      ...Array.from({ length: 14 }, (_, idx) => ({
        from: `N${String((idx % 8) + 1).padStart(2, '0')}`,
        to: `N${String(((idx + 1) % 8) + 1).padStart(2, '0')}`,
        has_evidence: true,
        source_file: `src/e${idx + 1}.ts`,
        source_line: idx + 10
      })),
      { from: 'N01', to: 'N03', has_evidence: false, source_file: null }
    ]

    const first = planDiagramSuggestion({ intent: 'Kiến trúc tổng thể', nodes, edges })
    const second = planDiagramSuggestion({ intent: 'Kiến trúc tổng thể', nodes, edges })
    expect(first.ir?.id).toBe(second.ir?.id)
    expect(first.node_ids).toHaveLength(DIAGRAM_BALANCED_BUDGET.maxNodes)
    expect(first.ir?.nodes.length).toBeLessThanOrEqual(9)
    expect(first.ir?.edges.length).toBeLessThanOrEqual(12)
    expect(first.ir?.truncated).toBe(true)
    expect(first.ir?.rejected_edges?.length).toBe(1)

    const seqPlan = planDiagramSuggestion({ intent: 'Trình tự thanh toán', hasOrder: true, nodes: nodes.slice(0, 3), edges: [] })
    expect(seqPlan.kind).toBe('sequence')
    const bfsPlan = planDiagramSuggestion({ intent: 'Quan hệ BFS', isBfsSet: true, nodes: nodes.slice(0, 3), edges: [] })
    expect(bfsPlan.kind).toBe('flowchart')
  })

  it('áp dụng đúng chế độ movable (7 loại) vs labels (3 loại) và lưu nháp .patch.json tách phiên không ghi đè nguồn', async () => {
    expect(STRUCTURAL_DIAGRAM_KINDS.size).toBe(7)
    expect(SEQUENTIAL_DIAGRAM_KINDS.size).toBe(3)
    for (const k of STRUCTURAL_DIAGRAM_KINDS) expect(directEditModeForKind(k)).toBe('movable')
    for (const k of SEQUENTIAL_DIAGRAM_KINDS) expect(directEditModeForKind(k)).toBe('labels')

    const dataDir = mkTmp('ng-patch-data-')
    const root = mkTmp('ng-patch-root-')
    const sourceFile = join(root, 'arch.ts')
    writeFileSync(sourceFile, 'export const original = true\n', 'utf8')

    // Sơ đồ cấu trúc -> movable giữ toạ độ + nhãn, ghi vào .patch.json theo phiên.
    const savedMovable = await saveDirectEditDraft({
      dataDir,
      projectId: 'pid-1',
      sessionId: 'sess-A',
      kind: 'architecture',
      patch: {
        diagram_id: 'diag-1',
        mode: 'movable',
        node_positions: { A: { x: 120, y: 80 } },
        label_overrides: { A: 'Gateway API' },
        updated_at: 1000
      }
    })
    expect(savedMovable.overwrittenSource).toBe(false)
    expect(savedMovable.patchPath.endsWith('.patch.json')).toBe(true)
    expect(readFileSync(sourceFile, 'utf8')).toBe('export const original = true\n')

    // Đọc nháp trả autoApplied: false và cách ly theo session.
    const loadedA = await loadDirectEditDraft({ dataDir, projectId: 'pid-1', sessionId: 'sess-A', diagramId: 'diag-1' })
    expect(loadedA?.autoApplied).toBe(false)
    expect(loadedA?.patch.label_overrides).toEqual({ A: 'Gateway API' })
    expect(loadedA?.patch.node_positions).toEqual({ A: { x: 120, y: 80 } })
    const loadedB = await loadDirectEditDraft({ dataDir, projectId: 'pid-1', sessionId: 'sess-B', diagramId: 'diag-1' })
    expect(loadedB).toBeNull()

    // Sơ đồ sequence -> labels-only tự loại bỏ node_positions.
    const savedSeq = await saveDirectEditDraft({
      dataDir,
      projectId: 'pid-1',
      sessionId: 'sess-A',
      kind: 'sequence',
      patch: {
        diagram_id: 'diag-seq',
        mode: 'movable',
        node_positions: { A: { x: 99, y: 99 } },
        label_overrides: { A: 'Client Request' },
        updated_at: 1001
      }
    })
    expect(savedSeq.patch.mode).toBe('labels')
    expect(savedSeq.patch.node_positions).toBeUndefined()
    const preview = applyDirectEditDraftPreview(
      {
        id: 'diag-seq',
        kind: 'sequence',
        nodes: [{ id: 'A', label: 'A' }],
        edges: [],
        node_budget: 9,
        edge_budget: 12,
        truncated: false
      },
      { diagram_id: 'diag-seq', mode: 'movable', node_positions: { A: { x: 50, y: 50 } }, label_overrides: { A: 'Client Request' }, updated_at: 1001 }
    )
    expect(preview.mode).toBe('labels')
    expect(preview.positions).toEqual({})
    expect(preview.ir.nodes[0].label).toBe('Client Request')

    // Kiểm tra các helper IPC cho M3.1-int.
    const ctx = { dataDir, rootOf: async () => root }
    const plannedIpc = await planDiagramFromIpc(ctx, 'pid-1', { intent: 'Kiến trúc', nodes: [{ id: 'A', label: 'A' }], edges: [] })
    expect(plannedIpc.ir?.nodes).toHaveLength(1)
    const diffIpc = await diffDiagramFromIpc(ctx, 'pid-1', {
      format: 'mermaid',
      content: 'flowchart TD\n  A --> B',
      graphNodes: [{ id: 'A', label: 'A' }, { id: 'B', label: 'B' }],
      graphEdges: [{ from: 'A', to: 'B' }]
    })
    expect(diffIpc.summary.match).toBe(1)
    const savedIpc = await saveDirectEditDraftFromIpc(ctx, 'pid-1', {
      sessionId: 'sess-ipc',
      kind: 'erd',
      patch: { diagram_id: 'diag-erd', mode: 'movable', label_overrides: { A: 'Users' }, updated_at: 2000 }
    })
    expect(savedIpc.overwrittenSource).toBe(false)
    expect((await loadDirectEditDraftFromIpc(ctx, 'pid-1', { sessionId: 'sess-ipc', diagramId: 'diag-erd' }))?.autoApplied).toBe(false)
    expect(await clearDirectEditDraftFromIpc(ctx, 'pid-1', { sessionId: 'sess-ipc', diagramId: 'diag-erd' })).toBe(true)
    expect(await clearDirectEditDraft({ dataDir, projectId: 'pid-1', sessionId: 'sess-A', diagramId: 'diag-1' })).toBe(true)
  })
})
