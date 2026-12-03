import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import { bundleOfflineLibs, localizeLibScripts } from '../src/main/features/export/offline-libs'

// Đúng dạng thẻ trong `engine/src/graphify/exporters/html.py` và `callflow_html.py` (vendor 0.9.120).
const VIS = `<script src="https://unpkg.com/vis-network@9.1.6/standalone/umd/vis-network.min.js"
        integrity="sha384-Ux6phic9PEHJ38YtrijhkzyJ8yQlH8i/+buBR8s3mAZOJrP1gwyvAcIYl3GWtpX1"
        crossorigin="anonymous"></script>`
const MERMAID = '<script src="https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js"></script>'
const LOCAL_MERMAID = '<script src="nexgraph-libs/mermaid-11.min.js"></script>'

/** Chạy đoạn dự phòng inline như trình duyệt: trả chuỗi `document.write` nhận được (hoặc null). */
function runFallback(html: string, globals: Record<string, unknown>): string | null {
  const inline = /<script>(window\.[\s\S]*?)<\/script>/.exec(html)?.[1]
  if (!inline) throw new Error('thiếu dòng dự phòng')
  let written: string | null = null
  runInNewContext(inline, { window: globals, document: { write: (s: string) => { written = s } } })
  return written
}

function setup(libs: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'ng-offline-'))
  const libsDir = join(dir, 'libs')
  mkdirSync(libsDir)
  for (const [name, text] of Object.entries(libs)) writeFileSync(join(libsDir, name), text)
  const out = join(dir, 'out')
  mkdirSync(out)
  return { libsDir, out }
}

describe('[MIN-P1a] HTML xuất chạy offline', () => {
  it('đổi src CDN sang nexgraph-libs/, thẻ cục bộ không có integrity/crossorigin', () => {
    const { html, libs } = localizeLibScripts(`<head>${VIS}${MERMAID}</head><script src="https://example.com/x.js"></script>`)
    expect(libs).toEqual(['vis-network-9.1.6.min.js', 'mermaid-11.min.js'])
    expect(html).toContain('<script src="nexgraph-libs/vis-network-9.1.6.min.js"></script><script>window.vis||')
    expect(html).toContain(`${LOCAL_MERMAID}<script>window.mermaid||`)
    expect(html).toContain('https://example.com/x.js') // URL lạ giữ nguyên, không đoán
  })

  it('thiếu tệp cục bộ (HTML gửi lẻ, xem trong app) thì ghi lại đúng thẻ CDN gốc, còn integrity', () => {
    const { html } = localizeLibScripts(VIS)
    expect(runFallback(html, { vis: {} })).toBeNull() // đã nạp từ nexgraph-libs: không tải CDN
    expect(runFallback(html, {})).toBe(VIS)
    // `</script>` trong chuỗi dự phòng phải được thoát, nếu không thẻ inline bị cắt sớm.
    expect(html.match(/<\/script>/g)).toHaveLength(2)
  })

  it('chép thư viện + giấy phép cạnh tệp HTML; tệp không phải HTML và HTML không có CDN không đổi', async () => {
    const { libsDir, out } = setup({ 'mermaid-11.min.js': '/* mermaid */', 'LICENSE-mermaid-MIT.txt': 'MIT', 'LICENSE-d3-ISC.txt': 'ISC' })
    const callflow = join(out, 'p-callflow.html')
    const plain = join(out, 'p.html')
    const json = join(out, 'p.json')
    writeFileSync(callflow, `<head>${MERMAID}</head>`)
    writeFileSync(plain, '<p>x</p>')
    writeFileSync(json, MERMAID)
    await bundleOfflineLibs([callflow, plain, json], libsDir)
    expect(readFileSync(callflow, 'utf8')).toContain(`<head>${LOCAL_MERMAID}<script>window.mermaid||`)
    expect(readdirSync(join(out, 'nexgraph-libs')).sort()).toEqual(['LICENSE-mermaid-MIT.txt', 'mermaid-11.min.js'])
    expect(readFileSync(join(out, 'nexgraph-libs', 'mermaid-11.min.js'), 'utf8')).toBe('/* mermaid */')
    expect(readFileSync(plain, 'utf8')).toBe('<p>x</p>')
    expect(readFileSync(json, 'utf8')).toBe(MERMAID)
    expect(readdirSync(out).filter((name) => name.endsWith('.tmp'))).toEqual([]) // không sót tệp tạm
  })

  it('không ghi đè tệp khác byte đã có trong nexgraph-libs/: thẻ đó giữ URL CDN', async () => {
    const { libsDir, out } = setup({ 'mermaid-11.min.js': '/* mermaid */', 'vis-network-9.1.6.min.js': '/* vis */' })
    mkdirSync(join(out, 'nexgraph-libs'))
    writeFileSync(join(out, 'nexgraph-libs', 'mermaid-11.min.js'), '/* bản của người dùng */')
    writeFileSync(join(out, 'nexgraph-libs', 'vis-network-9.1.6.min.js'), '/* vis */') // trùng byte: dùng lại
    const file = join(out, 'g.html')
    writeFileSync(file, VIS + MERMAID)
    await bundleOfflineLibs([file], libsDir)
    expect(readFileSync(join(out, 'nexgraph-libs', 'mermaid-11.min.js'), 'utf8')).toBe('/* bản của người dùng */')
    const html = readFileSync(file, 'utf8')
    expect(html).toContain('nexgraph-libs/vis-network-9.1.6.min.js')
    expect(html).toContain(MERMAID)
    expect(html).not.toContain(LOCAL_MERMAID)
  })

  it('thiếu thư viện đóng gói thì giữ nguyên HTML (vẫn chạy khi có mạng)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ng-offline-'))
    const file = join(dir, 'g.html')
    writeFileSync(file, VIS)
    await bundleOfflineLibs([file], join(dir, 'khong-co'))
    expect(readFileSync(file, 'utf8')).toBe(VIS)
  })

  it('thư viện thật đóng gói kèm app có đủ cho mọi URL đổi được, kèm giấy phép', () => {
    const { libs } = localizeLibScripts(VIS + MERMAID + '<script src="https://d3js.org/d3.v7.min.js"></script>')
    expect(libs).toHaveLength(3)
    const packaged = readdirSync(join(__dirname, '..', 'resources', 'graph-pages'))
    for (const lib of libs) expect(existsSync(join(__dirname, '..', 'resources', 'graph-pages', lib))).toBe(true)
    for (const prefix of ['LICENSE-vis-network-', 'LICENSE-mermaid-', 'LICENSE-d3-'])
      expect(packaged.some((name) => name.startsWith(prefix))).toBe(true)
  })
})
