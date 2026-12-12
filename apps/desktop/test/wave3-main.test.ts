// W3.1/W3.2/W3.6 (main): cổng ngữ nghĩa mã nguồn, định tuyến model nền, kiểm trích dẫn tường thuật
// và phục vụ trang wiki qua nxpage:// với containment thật.
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  isCodeSemanticAllowed, normalizeModelRouting, ollamaContextWarning, resolveBackgroundModel, resolveCodeSemantic
} from '../src/main/features/semantic/model-routing'
import { sanitizeNarrativeResult } from '../src/main/features/semantic/narrative-guard'
import { discoverGraphPages, handlePageRequest, resolveGraphPage } from '../src/main/features/graph-pages/pages'

describe('cổng ngữ nghĩa mã nguồn (mặc định tắt)', () => {
  it('không có gì lưu thì off + chưa đồng ý', () => {
    expect(resolveCodeSemantic(undefined, undefined)).toEqual({ mode: 'off', consent: false })
    expect(isCodeSemanticAllowed('off', false)).toBe(false)
  })

  it('giá trị đã lưu chỉ qua khi có đồng ý tường minh', () => {
    expect(resolveCodeSemantic('cloud_skeleton', '1')).toEqual({ mode: 'cloud_skeleton', consent: true })
    expect(resolveCodeSemantic('cloud_skeleton', undefined).consent).toBe(false)
    expect(isCodeSemanticAllowed('local_full', true)).toBe(true)
  })

  it('tuỳ chọn theo lệnh thắng giá trị đã lưu, kể cả tắt hẳn', () => {
    const r = resolveCodeSemantic('local_full', true, { codeSemanticMode: 'off' })
    expect(isCodeSemanticAllowed(r.mode, r.consent)).toBe(false)
    expect(resolveCodeSemantic('off', false, { codeSemanticMode: 'cloud_skeleton', codeSemanticConsent: true }))
      .toEqual({ mode: 'cloud_skeleton', consent: true })
  })

  it('mode rác bị coi như chưa đặt', () => {
    expect(resolveCodeSemantic('etre', 'yes')).toEqual({ mode: 'off', consent: false })
  })
})

describe('định tuyến model nền', () => {
  it('chuẩn hoá: rác thành mặc định, ghi đè hỏng bị loại', () => {
    expect(normalizeModelRouting('junk')).toEqual({ chatModel: null, backgroundModel: null })
    expect(normalizeModelRouting({
      chatModel: '  m-chat ',
      backgroundModel: 42,
      ollamaContextWarningTokens: 99_999_999,
      projectOverrides: { p1: { provider: 'ollama', model: 'qwen' }, p2: { provider: 'ollama' }, p3: 'junk' }
    })).toEqual({
      chatModel: 'm-chat',
      backgroundModel: null,
      ollamaContextWarningTokens: 1_000_000,
      projectOverrides: { p1: { provider: 'ollama', model: 'qwen' } }
    })
  })

  it('ghi đè theo dự án chỉ áp dụng khi khớp nhà cung cấp đang chọn', () => {
    const cfg = normalizeModelRouting({
      backgroundModel: 'model-nen',
      projectOverrides: { p1: { provider: 'ollama', model: 'model-rieng' } }
    })
    expect(resolveBackgroundModel(cfg, 'p1', { provider: 'ollama', id: 'model-chinh' }))
      .toEqual({ provider: 'ollama', id: 'model-rieng' })
    expect(resolveBackgroundModel(cfg, 'p1', { provider: 'khac', id: 'model-chinh' }))
      .toEqual({ provider: 'khac', id: 'model-nen' })
    expect(resolveBackgroundModel(cfg, 'p2', { provider: 'ollama', id: 'model-chinh' }))
      .toEqual({ provider: 'ollama', id: 'model-nen' })
    expect(resolveBackgroundModel(normalizeModelRouting(null), 'p1', { provider: 'ollama', id: 'model-chinh' }))
      .toEqual({ provider: 'ollama', id: 'model-chinh' })
  })

  it('cảnh báo cửa sổ ngữ cảnh theo ngưỡng đã đặt', () => {
    const cfg = normalizeModelRouting({ ollamaContextWarningTokens: 32_000 })
    expect(ollamaContextWarning(cfg, 8_192)).toContain('32000')
    expect(ollamaContextWarning(cfg, 64_000)).toBeNull()
    expect(ollamaContextWarning(cfg, undefined)).toBeNull()
  })
})

describe('kiểm lại trích dẫn tường thuật ở biên main', () => {
  it('hạ verified tự nhận khi không có node/tệp, cắt dòng hỏng, tính lại evidence_ratio', () => {
    const out = sanitizeNarrativeResult({
      target: 'tour_narrative',
      lang: 'xx',
      text: 'x',
      sections: [{
        title: 'T', body: 'B',
        citations: [
          { node_id: 'n1', file: 'a.py', line: 3, verified: true },
          { line: 0, verified: true }
        ]
      }],
      citations: [
        { node_id: 'n1', file: 'a.py', line: 3, verified: true },
        { file: 'b.py', line: -2, verified: true }
      ],
      labels: { '1': 'Nhãn', '2': '' }
    })
    expect(out.lang).toBe('vi')
    expect(out.citations).toHaveLength(3)
    expect(out.evidence_ratio).toEqual({ verified: 2, total: 3 })
    expect(out.citations[1]?.verified).toBe(false)
    expect(out.labels).toEqual({ '1': 'Nhãn' })
  })
})

describe('trang wiki qua nxpage://', () => {
  const setup = (): string => {
    const root = mkdtempSync(join(tmpdir(), 'ng-wave3-wiki-'))
    const wikiDir = join(root, '.nexgraph', 'proj-wiki')
    mkdirSync(wikiDir, { recursive: true })
    // Bài wiki engine xuất là Markdown thuần; HTML thô trong bài phải bị escape khi phục vụ.
    writeFileSync(join(wikiDir, 'index.md'), '# Xin chào wiki\n\n<script>alert(1)</script>\n\n[trang khác](other.md)\n')
    writeFileSync(join(root, 'secret.html'), 'secret')
    symlinkSync(join(root, 'secret.html'), join(wikiDir, 'evil.html'))
    return root
  }

  it('dò được trang wiki .md và dựng HTML an toàn khi phục vụ', async () => {
    const root = setup()
    const status = await discoverGraphPages(root)
    expect(status.wiki).toContain('proj-wiki/index.md')
    const url = `nxpage://p1/${encodeURIComponent('proj-wiki/index.md')}`
    const res = await handlePageRequest(url, { roots: new Map([['p1', root]]), libsDir: '/nonexistent-libs' })
    expect(res.status).toBe(200)
    const body = await res.text()
    expect(body).toContain('<h1')
    expect(body).toContain('Xin chào wiki')
    expect(body).not.toContain('<script>alert(1)</script>')
    expect(body).toContain('href="other.md"')
  })

  it('thoát thư mục và symlink ra ngoài đều bị chặn', async () => {
    const root = setup()
    expect(await resolveGraphPage(root, 'proj-wiki/evil.html')).toBeNull()
    const traversal = await handlePageRequest(
      `nxpage://p1/${encodeURIComponent('proj-wiki/../secret.html')}`,
      { roots: new Map([['p1', root]]), libsDir: '/nonexistent-libs' }
    )
    expect(traversal.status).toBe(403)
    const otherSubdir = await handlePageRequest(
      `nxpage://p1/${encodeURIComponent('sub/index.html')}`,
      { roots: new Map([['p1', root]]), libsDir: '/nonexistent-libs' }
    )
    expect(otherSubdir.status).toBe(403)
  })
})
