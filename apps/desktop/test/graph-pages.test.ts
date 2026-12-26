// NG-UI-1: protocol phục vụ `.nexgraph/` an toàn, thư viện cục bộ, CSP, rebrand.
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { realpath } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  GRAPH_JSON_WORKER_THRESHOLD_BYTES, LIB_URLS, LOCAL_LIBS_PREFIX, PAGE_CSP, VIS_INTEGRITY, WIKI_CSP, discoverGraphPages,
  handlePageRequest, handleWebRequest, injectCsp, isAllowedRequest, lineFromSourceLocation, localLibFor, localLibUrl,
  optimizeCallflowHtml, optimizeLargeGraphHtml, readGraphJsonCommunity, readGraphJsonIndex, rebrandHtml, resolveGraphPage,
  rewriteLocalLibUrls
} from '../src/main/features/graph-pages/pages'
import { canOpenPageSource } from '@nexgraph/contracts/graph-pages'

const fixture = () => {
  const root = mkdtempSync(join(tmpdir(), 'ng-pages-'))
  const dir = join(root, '.nexgraph')
  mkdirSync(dir)
  writeFileSync(join(dir, 'graph.html'), '<!DOCTYPE html><html><head><title>graphify - graphify-out/graph.html</title></head><body><h1>Graphify Graph</h1><script>const brand = "Graphify";</script></body></html>')
  writeFileSync(join(dir, 'GRAPH_TREE.html'), '<html><head><title>/ — graphify tree viewer</title></head><body><h1>/ — Knowledge Graph</h1></body></html>')
  writeFileSync(join(dir, 'demo-callflow.html'), '<html><head><title>demo — Call Flow</title></head><body></body></html>')
  writeFileSync(join(dir, 'graph.json'), '{"nodes":[]}')
  writeFileSync(join(root, 'secret.txt'), 'outside')
  return { root, dir }
}

const libs = () => {
  const dir = mkdtempSync(join(tmpdir(), 'ng-libs-'))
  writeFileSync(join(dir, 'vis-network-9.1.6.min.js'), readFileSync(new URL('../resources/graph-pages/vis-network-9.1.6.min.js', import.meta.url)))
  writeFileSync(join(dir, 'd3.v7.min.js'), readFileSync(new URL('../resources/graph-pages/d3.v7.min.js', import.meta.url)))
  writeFileSync(join(dir, 'mermaid-11.min.js'), readFileSync(new URL('../resources/graph-pages/mermaid-11.min.js', import.meta.url)))
  return dir
}

describe('byte vendor trên mọi OS (SRI Windows)', () => {
  it('.gitattributes đánh dấu thư viện là -text để checkout không đổi LF→CRLF', () => {
    const attrs = readFileSync(new URL('../../../.gitattributes', import.meta.url), 'utf8')
    expect(attrs).toMatch(/^apps\/desktop\/resources\/graph-pages\/\*\* -text$/m)
  })

  it('vis-network trong repo không có ký tự CR (SRI sha384 khớp sau checkout)', () => {
    const bytes = readFileSync(new URL('../resources/graph-pages/vis-network-9.1.6.min.js', import.meta.url))
    expect(bytes.includes(0x0d)).toBe(false)
  })
})

const roots = (pid: string, root: string) => new Map([[pid, root]])

describe('khám phá trang trong .nexgraph', () => {
  it('báo trang nào có mặt; tên callflow lấy theo tệp thật', async () => {
    const { root } = fixture()
    await expect(discoverGraphPages(root)).resolves.toEqual({ graph: true, tree: true, callflow: 'demo-callflow.html', wiki: [], dir: join(root, '.nexgraph') })
  })

  it('dự án chưa có .nexgraph → không trang nào (R-N3)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ng-empty-'))
    await expect(discoverGraphPages(root)).resolves.toMatchObject({ graph: false, tree: false, callflow: null })
  })

  it('graph.json lớn được parse trong worker (W4.3) và dựng cộng đồng đúng', async () => {
    const { root, dir } = fixture()
    const pad = 'x'.repeat(1500)
    const nodes: unknown[] = []
    for (let i = 0; i < 4000; i++) {
      nodes.push({ id: `n${i}`, label: `node-${i}-${pad}`, source_file: `f${i}.py`, source_location: `L${i + 1}`, community: 7 })
    }
    nodes.push({ id: 'hub', label: 'hub', source_file: 'f0.py', source_location: 'L1', community: 7 })
    const links = Array.from({ length: 50 }, (_, i) => ({ source: 'hub', target: `n${i}`, relation: 'CALLS' }))
    const text = JSON.stringify({ nodes, links })
    expect(text.length).toBeGreaterThan(GRAPH_JSON_WORKER_THRESHOLD_BYTES)
    writeFileSync(join(dir, 'graph.json'), text)
    const community = await readGraphJsonCommunity(root, 7)
    expect(community?.total).toBe(4001)
    expect(community?.nodes[0]?.id).toBe('hub')
  })

  it('F3: đọc bộ trang theo manifest thế hệ thay vì trộn tệp cấp ngoài', async () => {
    const { root, dir } = fixture()
    const generation = 'a'.repeat(32)
    const genDir = join(dir, '.pages', generation)
    mkdirSync(genDir, { recursive: true })
    writeFileSync(join(genDir, 'graph.html'), '<html><head><title>Bộ B</title></head><body>B</body></html>')
    writeFileSync(join(genDir, 'GRAPH_TREE.html'), '<html><body>tree B</body></html>')
    writeFileSync(join(genDir, 'demo-callflow.html'), '<html><body>flow B</body></html>')
    writeFileSync(join(genDir, 'graph.json'), '{"nodes":[{"id":"b","label":"B"}]}')
    writeFileSync(join(dir, 'pages.json'), JSON.stringify({
      version: 1, generation, files: ['graph.html', 'GRAPH_TREE.html', 'demo-callflow.html', 'graph.json'], stale: false
    }))
    await expect(discoverGraphPages(root)).resolves.toMatchObject({
      graph: true, tree: true, callflow: 'demo-callflow.html'
    })
    const page = await resolveGraphPage(root, 'graph.html')
    expect(page).toBe(await realpath(join(genDir, 'graph.html')))
    expect(readFileSync(page!, 'utf8')).toContain('Bộ B')
    const jsonPage = await resolveGraphPage(root, 'graph.json')
    expect(jsonPage).toBeTruthy()
    expect(readFileSync(jsonPage as string, 'utf8')).toContain('"label":"B"')
    const response = await handlePageRequest('nxpage://p1/graph.html', { roots: roots('p1', root), libsDir: libs() })
    expect(await response.text()).toContain('Bộ B')
  })

  it('P1-04: vẫn khám phá và phục vụ thư mục <repo>-wiki/ khi pages.json hợp lệ tồn tại', async () => {
    const { root, dir } = fixture()
    const generation = 'd'.repeat(32)
    const genDir = join(dir, '.pages', generation)
    mkdirSync(genDir, { recursive: true })
    writeFileSync(join(genDir, 'graph.html'), '<html><head><title>Bộ B</title></head><body>B</body></html>')
    writeFileSync(join(genDir, 'GRAPH_TREE.html'), '<html><body>tree B</body></html>')
    writeFileSync(join(genDir, 'demo-callflow.html'), '<html><body>flow B</body></html>')
    writeFileSync(join(genDir, 'graph.json'), '{"nodes":[]}')
    writeFileSync(join(dir, 'pages.json'), JSON.stringify({
      version: 1, generation, files: ['graph.html', 'GRAPH_TREE.html', 'demo-callflow.html', 'graph.json'], stale: false
    }))

    // Wiki đã xuất nằm ở cấp `.nexgraph/<repo>-wiki/` (ngoài manifest thế hệ).
    const wikiDir = join(dir, 'demo-wiki')
    mkdirSync(wikiDir)
    writeFileSync(join(wikiDir, 'index.md'), '# Wiki dự án\n\nNội dung bài mở đầu.')
    writeFileSync(join(wikiDir, 'auth.html'), '<html><body>Auth</body></html>')
    // Thư mục wiki giả (symlink ra ngoài) và tệp symlink thoát ra ngoài phải bị bỏ qua hoàn toàn.
    const outside = mkdtempSync(join(tmpdir(), 'ng-wiki-outside-'))
    writeFileSync(join(outside, 'secret.md'), '# Bí mật')
    symlinkSync(outside, join(dir, 'escape-wiki'), process.platform === 'win32' ? 'junction' : 'dir')
    symlinkSync(join(root, 'secret.txt'), join(wikiDir, 'leak.md'))
    symlinkSync(join(dir, 'graph.json'), join(wikiDir, 'sibling.html'))

    const status = await discoverGraphPages(root)
    expect(status).toMatchObject({
      graph: true,
      tree: true,
      callflow: 'demo-callflow.html',
      wiki: ['demo-wiki/auth.html', 'demo-wiki/index.md']
    })

    expect(await resolveGraphPage(root, 'demo-wiki/index.md')).toBe(await realpath(join(wikiDir, 'index.md')))
    expect(await resolveGraphPage(root, 'escape-wiki/secret.md')).toBeNull()
    expect(await resolveGraphPage(root, 'demo-wiki/leak.md')).toBeNull()
    expect(await resolveGraphPage(root, 'demo-wiki/sibling.html')).toBeNull()

    const wikiRes = await handlePageRequest(
      `nxpage://p1/${encodeURIComponent('demo-wiki/index.md')}`,
      { roots: roots('p1', root), libsDir: libs() }
    )
    expect(wikiRes.status).toBe(200)
    expect(await wikiRes.text()).toContain('Wiki dự án')
  })

  it('F3: manifest trỏ ra ngoài .nexgraph bị bỏ qua, quay về tệp cấp ngoài', async () => {
    const { root, dir } = fixture()
    const outside = mkdtempSync(join(tmpdir(), 'ng-outside-'))
    writeFileSync(join(outside, 'graph.html'), '<html><body>outside</body></html>')
    symlinkSync(outside, join(dir, '.pages'), process.platform === 'win32' ? 'junction' : 'dir')
    writeFileSync(join(dir, 'pages.json'), JSON.stringify({ version: 1, generation: 'b'.repeat(32), files: ['graph.html'] }))
    expect(await resolveGraphPage(root, 'graph.html')).toBe(await realpath(join(dir, 'graph.html')))
  })

  it('F3: manifest chỉ phục vụ đúng bộ thế hệ, không trộn tệp cấp ngoài khi thiếu tệp', async () => {
    const { root, dir } = fixture()
    const generation = 'c'.repeat(32)
    const genDir = join(dir, '.pages', generation)
    mkdirSync(genDir, { recursive: true })
    writeFileSync(join(genDir, 'graph.html'), '<html><head><title>Bộ B</title></head><body>B</body></html>')
    writeFileSync(join(genDir, 'GRAPH_TREE.html'), '<html><body>tree B</body></html>')
    writeFileSync(join(genDir, 'demo-callflow.html'), '<html><body>flow B</body></html>')
    writeFileSync(join(genDir, 'graph.json'), '{"nodes":[]}')
    writeFileSync(join(dir, 'pages.json'), JSON.stringify({
      version: 1, generation, files: ['graph.html', 'GRAPH_TREE.html', 'demo-callflow.html', 'graph.json'], stale: false
    }))
    // Tệp callflow cũ cấp ngoài không được phục vụ khi manifest đã trỏ bộ B.
    writeFileSync(join(dir, 'old-callflow.html'), '<html>old</html>')
    expect(await resolveGraphPage(root, 'old-callflow.html')).toBeNull()
    expect(await resolveGraphPage(root, 'graph.html')).toBe(await realpath(join(genDir, 'graph.html')))

    // Thế hệ thiếu tệp: bỏ manifest, quay về bộ cấp ngoài (không trộn hai nguồn).
    rmSync(join(genDir, 'graph.html'))
    const fallback = await resolveGraphPage(root, 'graph.html')
    expect(fallback).toBe(await realpath(join(dir, 'graph.html')))
  })

  it('F3: không phục vụ bộ thiếu tệp còn sót sau lần dựng đầu thất bại', async () => {
    const { root, dir } = fixture()
    rmSync(join(dir, 'GRAPH_TREE.html'))
    writeFileSync(join(dir, '.pages.stale'), 'incomplete')
    expect(await discoverGraphPages(root)).toMatchObject({ graph: false, tree: false, callflow: null, stale: true })
    expect(await resolveGraphPage(root, 'graph.html')).toBeNull()
    expect(await resolveGraphPage(root, 'graph.json')).toBeNull()
  })

  it('F3: mốc cảnh báo bộ trang cũ hiện trong trạng thái và biến mất khi dựng lại', async () => {
    const { root, dir } = fixture()
    writeFileSync(join(dir, '.pages.stale'), 'tree boom\n')
    await expect(discoverGraphPages(root)).resolves.toMatchObject({ stale: true, graph: true })
    rmSync(join(dir, '.pages.stale'))
    const status = await discoverGraphPages(root)
    expect(status.stale).toBeUndefined()
  })
})

describe('đường dẫn trang trong .nexgraph', () => {
  it('nhận tệp nằm trong .nexgraph', async () => {
    const { root, dir } = fixture()
    // macOS: /tmp là symlink tới /private/tmp — so bằng realpath như mọi test đường dẫn khác.
    await expect(resolveGraphPage(root, 'graph.html')).resolves.toBe(await realpath(join(dir, 'graph.html')))
  })

  it('chặn traversal và symlink ra ngoài', async () => {
    const { root, dir } = fixture()
    await expect(resolveGraphPage(root, '../secret.txt')).resolves.toBeNull()
    await expect(resolveGraphPage(root, '..%2Fsecret.txt')).resolves.toBeNull()
    await expect(resolveGraphPage(root, '/etc/passwd')).resolves.toBeNull()
    symlinkSync(join(root, 'secret.txt'), join(dir, 'leak.html'))
    await expect(resolveGraphPage(root, 'leak.html')).resolves.toBeNull()
  })
})

describe('rebrand + CSP ở lớp phục vụ (ADR 0025)', () => {
  it('đổi tên hiển thị nhưng không đụng mã trong <script>', () => {
    const out = rebrandHtml('<title>graphify - graphify-out/graph.html</title><h1>Graphify Graph</h1><script>const brand = "Graphify";</script>')
    expect(out).toBe('<title>NexGraph - .nexgraph/graph.html</title><h1>NexGraph Graph</h1><script>const brand = "Graphify";</script>')
  })

  it('chèn meta CSP ngay sau <head>', () => {
    const out = injectCsp('<html><head><meta charset="utf-8"></head><body></body></html>', PAGE_CSP)
    expect(out).toContain(`<head><meta http-equiv="Content-Security-Policy" content="${PAGE_CSP.replace(/"/g, '&quot;')}">`)
  })

  it('[M-01] injectCsp bỏ qua chú thích HTML chứa <head> (một dòng, nhiều dòng, --!>, chưa đóng) và <header>/<script>', () => {
    const meta = `<meta http-equiv="Content-Security-Policy" content="${PAGE_CSP.replace(/"/g, '&quot;')}">`
    const single = injectCsp('<!-- <head> --><html><head><title>ok</title></head><body></body></html>', PAGE_CSP)
    expect(single).toBe(`<!-- <head> --><html><head>${meta}<title>ok</title></head><body></body></html>`)

    const multi = injectCsp('<!--\n  <head data-fake="1">\n  comment\n-->\n<html><HEAD lang="vi"><title>ok</title></HEAD></html>', PAGE_CSP)
    expect(multi).toBe(`<!--\n  <head data-fake="1">\n  comment\n-->\n<html><HEAD lang="vi">${meta}<title>ok</title></HEAD></html>`)

    const bang = injectCsp('<!-- <head> --!><head></head>', PAGE_CSP)
    expect(bang).toBe(`<!-- <head> --!><head>${meta}</head>`)

    const unclosed = injectCsp('<!-- <head> unclosed', PAGE_CSP)
    expect(unclosed).toBe(`${meta}<!-- <head> unclosed`)

    const headerOnly = injectCsp('<html><body><header>hi</header></body></html>', PAGE_CSP)
    expect(headerOnly).toBe(`${meta}<html><body><header>hi</header></body></html>`)

    const scriptBeforeHead = injectCsp('<script>const s = "<head>";</script><head><title>t</title></head>', PAGE_CSP)
    expect(scriptBeforeHead).toBe(`<script>const s = "<head>";</script><head>${meta}<title>t</title></head>`)
  })
})

describe('hành động Mở mã từ panel nút đã chọn', () => {
  it('chỉ mở tệp thật nằm trong dự án; nguồn ảo/đường dẫn tuyệt đối/.. đều tắt', () => {
    expect(canOpenPageSource('src/a.ts')).toBe(true)
    expect(canOpenPageSource('apps\\desktop\\src\\a.ts')).toBe(true)
    expect(canOpenPageSource('nguon://cargo')).toBe(false)
    expect(canOpenPageSource('/etc/passwd')).toBe(false)
    expect(canOpenPageSource('C:\\Users\\x\\a.ts')).toBe(false)
    expect(canOpenPageSource('../outside.ts')).toBe(false)
    expect(canOpenPageSource('src/../../outside.ts')).toBe(false)
    expect(canOpenPageSource(null)).toBe(false)
  })
})

describe('chỉ mục graph.json cho cầu nối chọn nút', () => {
  it('id Graphify → tệp:dòng, đọc lại theo mtime', async () => {
    const { root, dir } = fixture()
    writeFileSync(join(dir, 'graph.json'), JSON.stringify({ nodes: [
      { id: 'src_service_order_createorder', source_file: 'src/service/order.ts', source_location: 'L5' },
      { id: 'no_source', label: 'x' }
    ] }))
    const index = await readGraphJsonIndex(root)
    expect(index.get('src_service_order_createorder')).toEqual({ file: 'src/service/order.ts', line: 5 })
    expect(index.get('no_source')).toEqual({ file: null, line: null })
    expect(index.get('missing')).toBeUndefined()
    expect(lineFromSourceLocation('L12-L20')).toBe(12)
    expect(lineFromSourceLocation('src/a.ts:L44')).toBe(44)
    expect(lineFromSourceLocation(null)).toBeNull()
  })

  it('không có graph.json → chỉ mục rỗng, không ném', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ng-nograph-'))
    await expect(readGraphJsonIndex(root)).resolves.toEqual(new Map())
  })
})

describe('neo thư mục .nexgraph vào gốc dự án', () => {
  it('.nexgraph là symlink ra ngoài gốc → không phát hiện, không phục vụ, không đọc chỉ mục', async () => {
    const root = mkdtempSync(join(tmpdir(), 'ng-link-root-'))
    const outside = mkdtempSync(join(tmpdir(), 'ng-link-out-'))
    writeFileSync(join(outside, 'graph.html'), '<html><head><title>graphify</title></head><body></body></html>')
    writeFileSync(join(outside, 'graph.json'), JSON.stringify({ nodes: [{ id: 'x', source_file: 'a.ts', source_location: 'L1' }] }))
    symlinkSync(outside, join(root, '.nexgraph'), process.platform === 'win32' ? 'junction' : 'dir')
    await expect(discoverGraphPages(root)).resolves.toMatchObject({ graph: false, tree: false, callflow: null })
    await expect(resolveGraphPage(root, 'graph.html')).resolves.toBeNull()
    await expect(readGraphJsonIndex(root)).resolves.toEqual(new Map())
    const res = await handlePageRequest('nxpage://pid-x/graph.html', { roots: new Map([['pid-x', root]]), libsDir: libs() })
    expect(res.status).toBe(404)
  })

  it('chặn tên có .. và backslash kiểu Windows', async () => {
    const { root } = fixture()
    for (const name of ['..\\secret.txt', 'sub\\graph.html', 'C:\\Windows\\win.ini', '..', '.']) {
      await expect(resolveGraphPage(root, name), name).resolves.toBeNull()
    }
    for (const path of ['..%5Csecret.txt', '..%2Fsecret.txt', 'C:%5CWindows%5Cwin.ini', '%2e%2e%5Csecret.txt']) {
      const res = await handlePageRequest(`nxpage://pid-1/${path}`, { roots: roots('pid-1', root), libsDir: libs() })
      expect(res.status, path).toBe(403)
    }
  })
})

describe('phục vụ trang qua scheme riêng', () => {
  it('200 + CSP (cả meta và HTTP header) + đổi tên, chỉ đọc trong .nexgraph', async () => {
    const { root, dir } = fixture()
    writeFileSync(join(dir, 'comment-head.html'), '<!-- <head> --><!DOCTYPE html><html><head><title>graphify</title></head><body></body></html>')
    const res = await handlePageRequest('nxpage://pid-1/graph.html', { roots: roots('pid-1', root), libsDir: libs() })
    expect(res.status).toBe(200)
    expect(res.headers.get('content-security-policy')).toBe(PAGE_CSP)
    const html = await res.text()
    expect(html).toContain('http-equiv="Content-Security-Policy"')
    expect(html).toContain('<title>NexGraph - .nexgraph/graph.html</title>')
    expect(html).not.toContain('<title>graphify')

    const commented = await handlePageRequest('nxpage://pid-1/comment-head.html', { roots: roots('pid-1', root), libsDir: libs() })
    expect(commented.status).toBe(200)
    expect(commented.headers.get('content-security-policy')).toBe(PAGE_CSP)
    const commentedHtml = await commented.text()
    expect(commentedHtml).toContain('<!-- <head> --><!DOCTYPE html><html><head><meta http-equiv="Content-Security-Policy"')
  })

  it('404 cho tệp không có, 403 cho dự án lạ và traversal', async () => {
    const { root } = fixture()
    const opts = { roots: roots('pid-1', root), libsDir: libs() }
    expect((await handlePageRequest('nxpage://pid-1/missing.html', opts)).status).toBe(404)
    expect((await handlePageRequest('nxpage://pid-2/graph.html', opts)).status).toBe(403)
    expect((await handlePageRequest('nxpage://pid-1/..%2Fsecret.txt', opts)).status).toBe(403)
    expect((await handlePageRequest('nxpage://pid-1/%2e%2e%2fsecret.txt', opts)).status).toBe(403)
  })

  it('chỉ phục vụ đuôi tệp cho phép', async () => {
    const { root } = fixture()
    const opts = { roots: roots('pid-1', root), libsDir: libs() }
    expect((await handlePageRequest('nxpage://pid-1/graph.json', opts)).status).toBe(200)
    expect((await handlePageRequest('nxpage://pid-1/graph.json', opts)).headers.get('content-type')).toContain('application/json')
  })
})

describe('thư viện đồ thị đóng gói cục bộ và PAGE_CSP không còn CDN ngoài', () => {
  it('PAGE_CSP không chứa bất kỳ domain ngoài nào và cho phép script-src cùng nguồn', () => {
    expect(PAGE_CSP).not.toMatch(/https?:\/\//i)
    expect(PAGE_CSP).not.toMatch(/unpkg|jsdelivr|d3js|cdnjs/i)
    expect(PAGE_CSP).toContain("script-src 'self' 'unsafe-inline'")
    expect(PAGE_CSP).toContain("connect-src 'none'")
  })

  it('ánh xạ đúng URL CDN Graphify sinh ra và mọi tệp thư viện tồn tại trên đĩa + được đóng gói', () => {
    expect(localLibFor('https://unpkg.com/vis-network@9.1.6/standalone/umd/vis-network.min.js')).toBe('vis-network-9.1.6.min.js')
    expect(localLibFor('https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js')).toBe('mermaid-11.min.js')
    expect(localLibFor('https://d3js.org/d3.v7.min.js')).toBe('d3.v7.min.js')
    expect(localLibFor('https://unpkg.com/vis-network@9.1.7/standalone/umd/vis-network.min.js')).toBeNull()
    expect(localLibFor('https://example.com/x.js')).toBeNull()

    const files = Object.values(LIB_URLS).flatMap((paths) => Object.values(paths))
    expect(files.length).toBeGreaterThanOrEqual(3)
    for (const file of files) {
      const bytes = readFileSync(new URL(`../resources/graph-pages/${file}`, import.meta.url))
      expect(bytes.length, file).toBeGreaterThan(10_000)
    }
    const builderCfg = readFileSync(new URL('../electron-builder.yml', import.meta.url), 'utf8')
    expect(builderCfg).toContain('from: resources/graph-pages')
    expect(builderCfg).toContain('to: graph-pages')
  })

  it('vis-network phải byte-identical để SRI của trang khớp', () => {
    const bytes = readFileSync(new URL('../resources/graph-pages/vis-network-9.1.6.min.js', import.meta.url))
    const digest = createHash('sha384').update(bytes).digest('base64')
    expect(digest).toBe(VIS_INTEGRITY)
  })

  it('rewriteLocalLibUrls đổi mọi thẻ script CDN sang đường dẫn cục bộ cùng nguồn, bỏ qua chú thích và thân script', () => {
    const raw = [
      '<!-- <script src="https://d3js.org/d3.v7.min.js"></script> -->',
      `<script src="https://unpkg.com/vis-network@9.1.6/standalone/umd/vis-network.min.js"\n        integrity="sha384-${VIS_INTEGRITY}"\n        crossorigin="anonymous"></script>`,
      '<script src="https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js"></script>',
      "<script src='https://d3js.org/d3.v7.min.js'></script>",
      '<script>const ref = "https://d3js.org/d3.v7.min.js";</script>',
      '<script src="https://example.com/other.js"></script>'
    ].join('\n')
    const out = rewriteLocalLibUrls(raw)
    expect(out).toContain('<!-- <script src="https://d3js.org/d3.v7.min.js"></script> -->')
    expect(out).toContain(`src="${localLibUrl('vis-network-9.1.6.min.js')}"`)
    expect(out).toContain(`integrity="sha384-${VIS_INTEGRITY}"`)
    expect(out).toContain(`src="${localLibUrl('mermaid-11.min.js')}"`)
    expect(out).toContain(`src='${localLibUrl('d3.v7.min.js')}'`)
    expect(out).toContain('const ref = "https://d3js.org/d3.v7.min.js";')
    expect(out).toContain('https://example.com/other.js')
  })

  it('handlePageRequest viết lại script CDN trong HTML và phục vụ thư viện qua nxpage://<pid>/_libs/<file>', async () => {
    const { root, dir } = fixture()
    writeFileSync(
      join(dir, 'graph.html'),
      `<!DOCTYPE html><html><head><script src="https://unpkg.com/vis-network@9.1.6/standalone/umd/vis-network.min.js" integrity="sha384-${VIS_INTEGRITY}" crossorigin="anonymous"></script></head><body></body></html>`
    )
    const opts = { roots: roots('pid-1', root), libsDir: libs() }
    const page = await handlePageRequest('nxpage://pid-1/graph.html', opts)
    expect(page.status).toBe(200)
    const html = await page.text()
    expect(html).toContain(`src="/${LOCAL_LIBS_PREFIX}vis-network-9.1.6.min.js"`)
    expect(html).not.toContain('https://unpkg.com')

    const visRes = await handlePageRequest(`nxpage://pid-1/${LOCAL_LIBS_PREFIX}vis-network-9.1.6.min.js`, opts)
    expect(visRes.status).toBe(200)
    expect((visRes.headers.get('content-type') ?? '')).toContain('javascript')
    expect(Buffer.from(await visRes.arrayBuffer()).length).toBeGreaterThan(700_000)

    const d3Res = await handlePageRequest(`nxpage://pid-1/${LOCAL_LIBS_PREFIX}d3.v7.min.js`, opts)
    expect(d3Res.status).toBe(200)
    const mermaidRes = await handlePageRequest(`nxpage://pid-1/${LOCAL_LIBS_PREFIX}mermaid-11.min.js`, opts)
    expect(mermaidRes.status).toBe(200)

    expect((await handlePageRequest(`nxpage://pid-1/${LOCAL_LIBS_PREFIX}unknown.js`, opts)).status).toBe(404)
    expect((await handlePageRequest(`nxpage://pid-1/${LOCAL_LIBS_PREFIX}..%2Fsecret.txt`, opts)).status).toBe(403)
    expect((await handlePageRequest(`nxpage://pid-2/${LOCAL_LIBS_PREFIX}d3.v7.min.js`, opts)).status).toBe(403)
  })

  it('chặn hoàn toàn mọi request https/http ngoài ở lớp webRequest và handleWebRequest', async () => {
    const libsDir = libs()
    expect((await handleWebRequest('https://unpkg.com/vis-network@9.1.6/standalone/umd/vis-network.min.js', { libsDir })).status).toBe(403)
    expect((await handleWebRequest('https://example.com/a.js', { libsDir })).status).toBe(403)

    expect(isAllowedRequest('nxpage://pid-1/graph.html')).toBe(true)
    expect(isAllowedRequest(`nxpage://pid-1/${LOCAL_LIBS_PREFIX}vis-network-9.1.6.min.js`)).toBe(true)
    expect(isAllowedRequest('devtools://devtools/bundled/inspector.html')).toBe(true)
    expect(isAllowedRequest('https://unpkg.com/vis-network@9.1.6/standalone/umd/vis-network.min.js')).toBe(false)
    expect(isAllowedRequest('https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js')).toBe(false)
    expect(isAllowedRequest('https://d3js.org/d3.v7.min.js')).toBe(false)
    expect(isAllowedRequest('https://example.com/track.js')).toBe(false)
    expect(isAllowedRequest('http://127.0.0.1:9999/x')).toBe(false)
    expect(isAllowedRequest('file:///etc/passwd')).toBe(false)
  })

  it('VQA-P1-02: optimizeLargeGraphHtml tối ưu đồ thị >500 nút sang bố cục cụm tức thì với cú pháp JS hợp lệ', () => {
    const sample = `<!DOCTYPE html><html><head><style>#graph { flex: 1; }</style></head><body><div id="graph"></div><script>
const RAW_NODES = [];
const RAW_EDGES = [];
const nodesDS = new vis.DataSet(RAW_NODES.map((n, i) => ({
  id: n.id, label: n.label,
  x: 30 * Math.sqrt(i) * Math.cos(i * 2.4),
  y: 30 * Math.sqrt(i) * Math.sin(i * 2.4),
  community: n.community, degree: n.degree
})));
const edgesDS = new vis.DataSet([]);
const container = document.getElementById('graph');
const network = new vis.Network(container, { nodes: nodesDS, edges: edgesDS }, {
  physics: {
    enabled: true,
    solver: 'forceAtlas2Based',
    forceAtlas2Based: { gravitationalConstant: -60 },
    stabilization: { iterations: 200, fit: true },
  },
  edges: { smooth: { type: 'continuous', roundness: 0.2 }, selectionWidth: 3 },
});
network.once('stabilizationIterationsDone', () => {
  network.setOptions({ physics: { enabled: false } });
});
</script></body></html>`
    const out = optimizeLargeGraphHtml(sample)
    expect(out).toContain('const __nxLarge = RAW_NODES.length > 500;')
    expect(out).toContain('enabled: !__nxLarge,')
    expect(out).toContain('smooth: __nxLarge ? false')
    expect(out).toContain('network.fit({ animation: false })')
    expect(out).toContain('#graph { flex: 1; min-width: 0; min-height: 0; height: 100%; }')
    const scriptMatch = out.match(/<script>([\s\S]*?)<\/script>/)
    expect(scriptMatch).not.toBeNull()
    expect(() => new Function(scriptMatch?.[1] ?? '')).not.toThrow()
  })

  it('P1-3: wiki Markdown áp dụng WIKI_CSP script-src none và chặn link javascript:/entity-encoded XSS', async () => {
    const { root, dir } = fixture()
    const wikiDir = join(dir, 'demo-wiki')
    mkdirSync(wikiDir)
    writeFileSync(
      join(wikiDir, 'xss.md'),
      [
        '# Bảo mật Wiki',
        '[js](javascript:alert(1))',
        '[entity](&#106;avascript:alert(2))',
        '[data](data:text/html,<script>alert(3)</script>)',
        '[safe](https://example.com/docs)',
        '<script>alert(4)</script>',
        '<img src="x" onerror="alert(5)">'
      ].join('\n\n')
    )
    const res = await handlePageRequest(
      `nxpage://p1/${encodeURIComponent('demo-wiki/xss.md')}`,
      { roots: roots('p1', root), libsDir: libs() }
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('content-security-policy')).toBe(WIKI_CSP)
    expect(WIKI_CSP).toContain("script-src 'none'")
    const html = await res.text()
    expect(html).not.toMatch(/href\s*=\s*["']\s*(?:javascript|vbscript|data):/i)
    expect(html).not.toContain('&#106;avascript:')
    expect(html).not.toContain('<script>alert(4)</script>')
    expect(html).not.toMatch(/<img\b[^>]*\sonerror\s*=/i)
    expect(html).toContain('&lt;img src=&quot;x&quot;')
    expect(html).toContain('https://example.com/docs')
  })

  it('LIVE-P0-05: optimizeCallflowHtml đưa thẻ script mermaid ra khỏi <head> để không chặn sơn khung đầu', () => {
    const raw = `<!DOCTYPE html><html><head><title>Call Flow</title><script src="/${LOCAL_LIBS_PREFIX}mermaid-11.min.js"></script></head><body><div class="mermaid">graph TD\nA-->B</div><script>mermaid.initialize({startOnLoad:true});</script></body></html>`
    const out = optimizeCallflowHtml(raw)
    const headClose = out.indexOf('</head>')
    const mermaidIdx = out.indexOf('mermaid-11.min.js')
    const initIdx = out.indexOf('mermaid.initialize')
    expect(headClose).toBeGreaterThan(0)
    expect(mermaidIdx).toBeGreaterThan(headClose)
    expect(mermaidIdx).toBeLessThan(initIdx)
  })
})
