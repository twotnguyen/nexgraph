import { mkdtempSync, readFileSync, writeFileSync, mkdirSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { bundleOfflineLibs, localizeLibScripts } from '../src/main/features/export/offline-libs'

// Đúng dạng thẻ trong `engine/src/graphify/exporters/html.py` và `callflow_html.py` (vendor 0.9.120).
const VIS = `<script src="https://unpkg.com/vis-network@9.1.6/standalone/umd/vis-network.min.js"
        integrity="sha384-Ux6phic9PEHJ38YtrijhkzyJ8yQlH8i/+buBR8s3mAZOJrP1gwyvAcIYl3GWtpX1"
        crossorigin="anonymous"></script>`
const MERMAID = '<script src="https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.min.js"></script>'

describe('[MIN-P1a] HTML xuất chạy offline', () => {
  it('đổi src CDN sang nexgraph-libs/ và bỏ integrity/crossorigin', () => {
    const { html, libs } = localizeLibScripts(`<head>${VIS}${MERMAID}</head><script src="https://example.com/x.js"></script>`)
    expect(libs).toEqual(['vis-network-9.1.6.min.js', 'mermaid-11.min.js'])
    expect(html).toContain('<script src="nexgraph-libs/vis-network-9.1.6.min.js"></script>')
    expect(html).toContain('<script src="nexgraph-libs/mermaid-11.min.js"></script>')
    expect(html).not.toMatch(/unpkg\.com|cdn\.jsdelivr\.net|integrity|crossorigin/)
    expect(html).toContain('https://example.com/x.js') // URL lạ giữ nguyên, không đoán
  })

  it('chép thư viện cạnh tệp HTML; tệp không phải HTML và HTML không có CDN không đổi', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ng-offline-'))
    const libsDir = join(dir, 'libs')
    mkdirSync(libsDir)
    writeFileSync(join(libsDir, 'mermaid-11.min.js'), '/* mermaid */')
    const out = join(dir, 'out')
    mkdirSync(out)
    const callflow = join(out, 'p-callflow.html')
    const plain = join(out, 'p.html')
    const json = join(out, 'p.json')
    writeFileSync(callflow, `<head>${MERMAID}</head>`)
    writeFileSync(plain, '<p>x</p>')
    writeFileSync(json, MERMAID)
    await bundleOfflineLibs([callflow, plain, json], libsDir)
    expect(readFileSync(callflow, 'utf8')).toBe('<head><script src="nexgraph-libs/mermaid-11.min.js"></script></head>')
    expect(readFileSync(join(out, 'nexgraph-libs', 'mermaid-11.min.js'), 'utf8')).toBe('/* mermaid */')
    expect(readFileSync(plain, 'utf8')).toBe('<p>x</p>')
    expect(readFileSync(json, 'utf8')).toBe(MERMAID)
  })

  it('thiếu thư viện đóng gói thì giữ nguyên HTML (vẫn chạy khi có mạng)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ng-offline-'))
    const file = join(dir, 'g.html')
    writeFileSync(file, VIS)
    await bundleOfflineLibs([file], join(dir, 'khong-co'))
    expect(readFileSync(file, 'utf8')).toBe(VIS)
  })

  it('thư viện thật đóng gói kèm app có đủ cho mọi URL đổi được', () => {
    const { libs } = localizeLibScripts(VIS + MERMAID)
    for (const lib of libs) expect(existsSync(join(__dirname, '..', 'resources', 'graph-pages', lib))).toBe(true)
  })
})
