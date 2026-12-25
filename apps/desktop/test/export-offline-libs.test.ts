import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runInNewContext } from 'node:vm'
import { describe, expect, it } from 'vitest'
import {
  bundleOfflineLibs,
  bundleSelfContainedOfflineExport,
  inlineOfflineLibsHtml,
  localizeLibScripts,
  localizeLibScriptsStrict,
  stripExternalCssImports,
  verifyZeroExternalAssets
} from '../src/main/features/export/offline-libs'
import {
  ALL_EXPORT_FORMATS,
  atomicPublishExportFile,
  buildOfflineExportManifest,
  evaluateDiagramQualityGate,
  formatDiagramReviewForNex,
  formatExportPreviewForNex,
  LEGACY_EXPORT_FORMATS,
  OFFLINE_EXPORT_FORMATS,
  resolveContainedExportPath,
  stageAndPublishOfflineExports,
  verifyGraphXmlRoundtrip,
  verifyObsidianVaultLinks
} from '../src/main/features/export/quality-gate-ipc'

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
  const dir = realpathSync.native(mkdtempSync(join(tmpdir(), 'ng-offline-')))
  const libsDir = join(dir, 'libs')
  mkdirSync(libsDir)
  for (const [name, text] of Object.entries(libs)) writeFileSync(join(libsDir, name), text)
  const out = join(dir, 'out')
  mkdirSync(out)
  return { dir, libsDir, out }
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
    const { libs } = localizeLibScripts(`${VIS + MERMAID}<script src="https://d3js.org/d3.v7.min.js"></script>`)
    expect(libs).toEqual(['vis-network-9.1.6.min.js', 'mermaid-11.min.js', 'd3.v7.min.js'])
    const packaged = readdirSync(join(__dirname, '..', 'resources', 'graph-pages'))
    for (const lib of libs) expect(existsSync(join(__dirname, '..', 'resources', 'graph-pages', lib))).toBe(true)
    for (const prefix of ['LICENSE-vis-network-', 'LICENSE-mermaid-', 'LICENSE-d3-'])
      expect(packaged.some((name) => name.startsWith(prefix))).toBe(true)
  })
})

describe('[G032 I04/I05] Tự chứa 0 CDN / 0 @import, kiểm chất lượng 4 nhóm và atomic publish', () => {
  it('localizeLibScriptsStrict và inlineOfflineLibsHtml ép 0 CDN URL và 0 @import (thoát </script> an toàn)', async () => {
    const { libsDir } = setup({
      'mermaid-11.min.js': 'window.mermaid = { version: "</script>11" };',
      'vis-network-9.1.6.min.js': 'window.vis = {};'
    })
    const dirtyHtml =
      '<!DOCTYPE html><html><head>' +
      '<style>@import url("https://fonts.googleapis.com/css2?family=Inter"); body{background:url(https://cdn.example/bg.png)}</style>' +
      '<link rel="stylesheet" href="https://cdn.example/app.css">' +
      VIS +
      MERMAID +
      '</head><body><h1>Điều phối tiếng Việt</h1></body></html>'

    const strict = localizeLibScriptsStrict(dirtyHtml)
    expect(strict.libs).toEqual(['vis-network-9.1.6.min.js', 'mermaid-11.min.js'])
    expect(strict.html).not.toContain('document.write')

    const inlined = await inlineOfflineLibsHtml(dirtyHtml, libsDir)
    expect(inlined.inlinedLibs).toEqual(['vis-network-9.1.6.min.js', 'mermaid-11.min.js'])
    expect(inlined.strippedExternalCount).toBeGreaterThanOrEqual(3)
    expect(inlined.externalUrls).toEqual([])
    expect(inlined.atImports).toEqual([])
    expect(inlined.html).toContain('<\\/script>11')
    expect(inlined.html).toContain('Điều phối tiếng Việt')
  })

  it('stripExternalCssImports và verifyZeroExternalAssets cho phép xmlns SVG chuẩn nhưng chặn @import và CDN', () => {
    const svg =
      '<svg xmlns="http://www.w3.org/2000/svg" role="img">' +
      '<style>@import "https://fonts.example/a.css";</style>' +
      '<text x="10" y="20">Nút B tiếng Việt</text></svg>'
    const before = verifyZeroExternalAssets(svg, { allowStandardXmlns: true })
    expect(before.clean).toBe(false)
    expect(before.atImports.length).toBe(1)

    const { content, removedCount } = stripExternalCssImports(svg)
    expect(removedCount).toBe(1)
    const after = verifyZeroExternalAssets(content, { allowStandardXmlns: true })
    expect(after.clean).toBe(true)
    expect(content).toContain('xmlns="http://www.w3.org/2000/svg"')
  })

  it('bundleSelfContainedOfflineExport xử lý atomic và khi huỷ giữ nguyên 100% nội dung đích cũ', async () => {
    const { libsDir, out } = setup({ 'mermaid-11.min.js': 'window.mermaid={};' })
    const target = join(out, 'report.html')
    const original = `<html><head>${MERMAID}</head><body><p>Cũ</p></body></html>`
    writeFileSync(target, original, 'utf8')

    const controller = new AbortController()
    controller.abort()
    await bundleSelfContainedOfflineExport([target], libsDir, { signal: controller.signal })
    expect(readFileSync(target, 'utf8')).toBe(original)
    expect(readdirSync(out).filter((f) => f.endsWith('.tmp'))).toEqual([])
  })

  it('quality-gate-ipc: bảo toàn 14 ExportFormat cũ + đủ 7 định dạng ngoại tuyến M3', () => {
    expect(LEGACY_EXPORT_FORMATS).toHaveLength(14)
    expect(OFFLINE_EXPORT_FORMATS).toEqual(['html', 'handout', 'pdf', 'svg', 'graphml', 'gexf', 'obsidian'])
    expect(ALL_EXPORT_FORMATS).toHaveLength(17)
  })

  it('evaluateDiagramQualityGate kiểm 4 nhóm, phát hiện hộp đè/nhãn tiếng Việt tràn, thiếu bằng chứng và privateMarkerCount > 0', () => {
    const review = evaluateDiagramQualityGate({
      revision: 'rev-123',
      fontSize: 14,
      labelLimit: 24,
      viewportWidth: 800,
      viewportHeight: 600,
      nodes: [
        { id: 'A', label: 'A', file: 'src/a.ts', line: 1, hasEvidence: true },
        { id: 'B', label: 'Điều phối xử lý đơn hàng tiếng Việt dài', file: 'src/b.ts', line: 2, hasEvidence: true },
        { id: 'C', label: 'C bị loại', file: 'src/c.ts', excluded: true },
        { id: 'D', label: 'D thiếu bằng chứng', file: null, hasEvidence: false }
      ],
      edges: [
        { from: 'A', to: 'B', hasEvidence: true, file: 'src/a.ts', line: 5 },
        { from: 'B', to: 'C', hasEvidence: true, file: 'src/b.ts' }
      ],
      boxes: [
        { id: 'A', nodeId: 'A', label: 'A', x: 10, y: 10, width: 100, height: 40, file: 'src/a.ts', line: 1 },
        { id: 'B', nodeId: 'B', label: 'Điều phối xử lý đơn hàng tiếng Việt dài', x: 50, y: 20, width: 80, height: 40, file: 'src/b.ts', line: 2 }
      ],
      annotations: [
        { id: 'ann-pub', body: 'Ghi chú công khai', shared: true },
        { id: 'ann-priv', body: 'PRIVATE_SECRET_MARKER', shared: false }
      ],
      privateMarkers: ['PRIVATE_SECRET_MARKER'],
      rawContent: '<svg><text>PRIVATE_SECRET_MARKER</text></svg>'
    })

    expect(review.measured_geometry).toBe(true)
    expect(review.fail_closed_blocked).toBe(true)
    expect(review.stats.hidden_nodes).toBe(1)
    expect(review.stats.overlapping_labels).toBe(1)
    expect(review.stats.clipped_labels).toBeGreaterThanOrEqual(1)
    expect(review.stats.private_marker_count).toBe(1)
    expect(review.issues.some((i) => i.group === 'content' && i.code === 'private_marker_leak')).toBe(true)
    expect(review.issues.some((i) => i.group === 'geometry' && i.code === 'box_overlap')).toBe(true)
    expect(review.issues.some((i) => i.group === 'geometry' && i.code === 'label_overflow')).toBe(true)
    expect(review.issues.some((i) => i.group === 'source' && i.code === 'missing_evidence' && i.node_id === 'D')).toBe(true)

    // Không có boxes -> phải báo chưa đo hình học, không tự tuyên bố đạt
    const unmeasured = evaluateDiagramQualityGate({
      nodes: [{ id: 'A', label: 'A', file: 'src/a.ts', hasEvidence: true }],
      edges: []
    })
    expect(unmeasured.measured_geometry).toBe(false)
    expect(unmeasured.issues.some((i) => i.group === 'geometry' && i.code === 'geometry_unmeasured')).toBe(true)
  })

  it('buildOfflineExportManifest lọc SourcePolicy, loại ghi chú riêng tư và đặt privateMarkerCount: 0', () => {
    const manifest = buildOfflineExportManifest({
      revision: 'commit-42',
      scope: { kind: 'all' },
      nodes: [
        { id: 'A', label: 'Nút A', file: 'src/a.ts', hasEvidence: true },
        { id: 'B', label: 'Nút B', file: 'src/b.ts', hasEvidence: true },
        { id: 'C', label: 'Nút C', file: 'src/c.ts', excluded: true }
      ],
      edges: [
        { from: 'A', to: 'B', hasEvidence: true, file: 'src/a.ts', line: 3 },
        { from: 'B', to: 'C', hasEvidence: true, file: 'src/b.ts', line: 4 }
      ],
      boxes: [
        { id: 'A', label: 'Nút A', x: 0, y: 0, width: 120, height: 40 },
        { id: 'B', label: 'Nút B', x: 160, y: 0, width: 120, height: 40 }
      ],
      annotations: [
        { id: 'pub-1', body: 'Ghi chú công khai về A->B', shared: true },
        { id: 'priv-1', body: 'Chứa PRIVATE_SECRET_MARKER', shared: false }
      ],
      privateMarkers: ['PRIVATE_SECRET_MARKER']
    })

    expect(manifest.revision).toBe('commit-42')
    expect(manifest.included_node_ids).toEqual(['A', 'B'])
    expect(manifest.excluded_node_count).toBe(1)
    expect(manifest.included_edge_count).toBe(1)
    expect(manifest.included_annotation_ids).toEqual(['pub-1'])
    expect(manifest.private_marker_count).toBe(0)
    expect(manifest.external_network_requests).toBe(0)
    expect(manifest.quality_gate.fail_closed_blocked).toBe(false)

    const reviewPrompt = formatDiagramReviewForNex(manifest.quality_gate)
    expect(reviewPrompt).toContain('@diagram.review')
    expect(reviewPrompt).toContain('ĐẠT')
    const previewPrompt = formatExportPreviewForNex(manifest)
    expect(previewPrompt).toContain('@export.preview')
    expect(previewPrompt).toContain('privateMarkerCount: 0')
    expect(previewPrompt).not.toContain('PRIVATE_SECRET_MARKER')
  })

  it('containment NEXGRAPH_EXPORT_ROOT, fail-closed và atomic publish giữ nguyên tệp đích cũ khi huỷ', async () => {
    const { dir, out } = setup({})
    const outside = join(dir, 'outside.html')
    expect(() => resolveContainedExportPath({ baseDir: out, relativePath: '../outside.html', exportRoot: out })).toThrow()
    expect(() => resolveContainedExportPath({ baseDir: out, relativePath: '.env', exportRoot: out })).toThrow()
    expect(() => resolveContainedExportPath({ baseDir: out, relativePath: 'ok.html', exportRoot: join(dir, 'other') })).toThrow()
    expect(resolveContainedExportPath({ baseDir: out, relativePath: 'ok.html', exportRoot: out })).toBe(join(out, 'ok.html'))
    expect(existsSync(outside)).toBe(false)

    const dest = join(out, 'existing.html')
    writeFileSync(dest, 'OLD_CONTENT_MUST_STAY', 'utf8')
    const ctrl = new AbortController()
    ctrl.abort()
    const pubRes = await atomicPublishExportFile(dest, 'NEW_CONTENT', { signal: ctrl.signal, baseDir: out })
    expect(pubRes.cancelled).toBe(true)
    expect(pubRes.destinationPreserved).toBe(true)
    expect(readFileSync(dest, 'utf8')).toBe('OLD_CONTENT_MUST_STAY')
    expect(readdirSync(out).filter((f) => f.endsWith('.tmp'))).toEqual([])

    const blockedManifest = buildOfflineExportManifest({
      nodes: [{ id: 'A', label: 'PRIVATE_SECRET_MARKER', file: 'src/a.ts' }],
      privateMarkers: ['PRIVATE_SECRET_MARKER']
    })
    await expect(
      stageAndPublishOfflineExports({
        baseDir: out,
        exportRoot: out,
        manifest: blockedManifest,
        items: [{ format: 'html', relativePath: 'blocked.html', content: '<html/>' }]
      })
    ).rejects.toThrow(/Cổng chất lượng I04 đang chặn/)

    const cleanManifest = buildOfflineExportManifest({
      revision: 'r1',
      nodes: [{ id: 'A', label: 'A', file: 'src/a.ts' }],
      boxes: [{ id: 'A', label: 'A', x: 0, y: 0, width: 100, height: 40 }]
    })
    const cancelCtrl = new AbortController()
    cancelCtrl.abort()
    const cancelledRun = await stageAndPublishOfflineExports({
      baseDir: out,
      exportRoot: out,
      manifest: cleanManifest,
      items: [{ format: 'html', relativePath: 'existing.html', content: '<html>new</html>' }],
      signal: cancelCtrl.signal
    })
    expect(cancelledRun.cancelled).toBe(true)
    expect(cancelledRun.destination_preserved).toBe(true)
    expect(readFileSync(dest, 'utf8')).toBe('OLD_CONTENT_MUST_STAY')
  })

  it('verifyGraphXmlRoundtrip và verifyObsidianVaultLinks kiểm đọc ngược an toàn GraphML/GEXF/Obsidian', () => {
    const graphml =
      '<?xml version="1.0" encoding="UTF-8"?>' +
      '<graphml xmlns="http://graphml.graphdrawing.org/xmlns"><graph edgedefault="directed">' +
      '<node id="A"/><node id="B"/><edge id="e1" source="A" target="B"/></graph></graphml>'
    expect(verifyGraphXmlRoundtrip(graphml, 'graphml')).toEqual({
      safe: true,
      nodesReadBack: 2,
      edgesReadBack: 1,
      directedEdges: 1,
      error: null
    })

    const gexf =
      '<gexf version="1.3"><graph defaultedgetype="directed"><nodes>' +
      '<node id="A" label="A"/><node id="B" label="B"/></nodes>' +
      '<edges><edge id="0" source="A" target="B"/></edges></graph></gexf>'
    expect(verifyGraphXmlRoundtrip(gexf, 'gexf')).toEqual({
      safe: true,
      nodesReadBack: 2,
      edgesReadBack: 1,
      directedEdges: 1,
      error: null
    })

    const xxe = '<!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]><graphml/>'
    expect(verifyGraphXmlRoundtrip(xxe, 'graphml').safe).toBe(false)

    const { out } = setup({})
    const vaultCheck = verifyObsidianVaultLinks(
      [
        { relPath: 'A.md', content: 'Liên kết tới [[B]]' },
        { relPath: 'B.md', content: 'Liên kết ngược [[A]]' }
      ],
      out
    )
    expect(vaultCheck).toEqual({
      safe: true,
      wikilinkCount: 2,
      duplicateStems: [],
      outsidePaths: []
    })
  })

  it('evaluateDiagramQualityGate chặn inline XSS và <template shadowrootmode> kể cả khi mã hoá HTML entity', () => {
    for (const payload of [
      '<div><script>alert(1)</script></div>',
      '<template shadowrootmode="open"><iframe srcdoc="x"></iframe></template>',
      '<div>&lt;script&gt;alert(1)&lt;/script&gt;</div>',
      '<div>&#x3c;template shadowrootmode=open&#x3e;x&#x3c;/template&#x3e;</div>',
      '<svg onload="alert(1)"><a href="javascript:alert(1)">x</a></svg>',
      '<style>@import "local.css";</style>'
    ]) {
      const review = evaluateDiagramQualityGate({
        revision: 'rev-xss',
        measuredGeometry: true,
        nodes: [{ id: 'A', label: 'A', file: 'src/a.ts' }],
        boxes: [{ id: 'A', label: 'A', x: 0, y: 0, width: 100, height: 40 }],
        rawContent: payload
      })
      expect(review.fail_closed_blocked).toBe(true)
      expect(review.issues.some((i) => i.severity === 'error' && (i.code === 'unsafe_inline_xss' || i.code === 'external_url_or_import'))).toBe(true)
    }
  })
})
