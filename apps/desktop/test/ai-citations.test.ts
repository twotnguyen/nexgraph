import { describe, expect, it, vi } from 'vitest'
import { EngineApiError, type EngineApi } from '../src/main/platform/engine/api'
import {
  computeCitationMetrics, evaluateCitations, isAbstentionResponse, parseCitations, refreshCitationHashes, snapCitationsToSymbols,
  verifyCitationClick, verifyCitations, verifySymbolRanges
} from '../src/main/features/agent/citations'
import { NEXGRAPH_RULES } from '../src/main/features/agent/skill'

describe('citations', () => {
  it('đọc các dạng trích dẫn', () => {
    expect(parseCitations('A [[src/auth.service.ts:28-52]] B [[lib/x.dart:55]] C [[src/auth.service.ts:28-52]] D [[không phải]]')).toEqual([
      { raw: '[[src/auth.service.ts:28-52]]', file: 'src/auth.service.ts', start: 28, end: 52 },
      { raw: '[[lib/x.dart:55]]', file: 'lib/x.dart', start: 55, end: 55 }])
  })

  it('AI-01: đọc trích dẫn không ngoặc như model thật trả lời, có cả gạch ngang dài', async () => {
    expect(parseCitations('lib/a.dart:10–42\nsrc/main/app.ts:7.')).toEqual([
      { raw: 'lib/a.dart:10–42', file: 'lib/a.dart', start: 10, end: 42 },
      { raw: 'src/main/app.ts:7', file: 'src/main/app.ts', start: 7, end: 7 }])
    // Câu văn tiếng Việt đứng ngay trước trích dẫn: verifyCitations bỏ chữ thừa khi engine xác nhận tệp.
    const code = vi.fn(async (_p: string, file: string, start: number, end: number) => {
      if (file !== 'engine/src/nexgraph_engine/run.py') throw new EngineApiError(404, 'file_not_found', '')
      return { file, start, end, text: 'x', language: null, stale: false }
    })
    expect(await verifyCitations({ code } as unknown as EngineApi, 'p1', 'Theo engine/src/nexgraph_engine/run.py:96-98 thì usage luôn 0.')).toEqual([
      { raw: 'Theo engine/src/nexgraph_engine/run.py:96-98', file: 'engine/src/nexgraph_engine/run.py', start: 96, end: 98, valid: true, reason: null, snippet_hash: expect.stringMatching(/^[0-9a-f]{64}$/) }])
    // Dạng có ngoặc không bị đếm hai lần; dạng Markdown link vẫn đọc được.
    expect(parseCitations('[[lib/a.dart:10–42]]')).toEqual([{ raw: '[[lib/a.dart:10–42]]', file: 'lib/a.dart', start: 10, end: 42 }])
    expect(parseCitations('[lib/a.dart:10-42](https://example.com/x)')).toEqual([{ raw: 'lib/a.dart:10-42', file: 'lib/a.dart', start: 10, end: 42 }])
  })

  it('M1: bỏ tiền tố gạch đầu dòng/số thứ tự/tiêu đề để số đếm khớp đúng chip sẽ vẽ', () => {
    // Markdown bỏ "- ", "1. ", "## " trước khi renderer thấy text node; `raw` phải bỏ luôn,
    // nếu không panel báo "N/N đã xác minh" mà không có chip nào bấm được.
    expect(parseCitations('- service.py:1-2\n1. app.py:8-9\n## flow app/service.py:4-7')).toEqual([
      { raw: 'service.py:1-2', file: 'service.py', start: 1, end: 2 },
      { raw: 'app.py:8-9', file: 'app.py', start: 8, end: 9 },
      { raw: 'flow app/service.py:4-7', file: 'flow app/service.py', start: 4, end: 7 }])
    // Trích dẫn trong inline code và trong danh sách có ngoặc vẫn đọc được, không dính dấu `.
    expect(parseCitations('- [[service.py:4-7]]\n- `app.py:8-9`')).toEqual([
      { raw: '[[service.py:4-7]]', file: 'service.py', start: 4, end: 7 },
      { raw: 'app.py:8-9', file: 'app.py', start: 8, end: 9 }])
  })

  it('AI-01: không bắt nhầm giờ, mục, URL, số phiên bản hay placeholder', () => {
    expect(parseCitations('Lúc 10:30 · mục 3:12-15 · https://example.com:8080/a · bản 1.2.3:45 · [[không phải]] · [[file:start-end]] · ngày 2026-11-23:5-7')).toEqual([])
  })

  it('AI-01: chỉ dẫn hệ thống dạy đúng dạng có ngoặc mà parser đọc được', () => {
    expect(NEXGRAPH_RULES).toContain('[[đường_dẫn:dòng_đầu–dòng_cuối]]')
    expect(NEXGRAPH_RULES).not.toContain('[[file:start-end]]')
    // Chuẩn hoá khoảng: đúng dòng khai báo tới dòng đóng của symbol, không đoán số dòng.
    expect(NEXGRAPH_RULES).toContain('không đoán số dòng')
    expect(NEXGRAPH_RULES).toContain('không trích nguyên tệp')
  })

  it('snapCitationsToSymbols: kẹp khoảng tràn vừa phải về ranh giới symbol, giữ khoảng rộng ôm nhiều symbol', () => {
    const base = { raw: '', file: 'a.ts', valid: true, reason: null, symbolMatched: false, symbolLabel: 'pay', symbolRange: [10, 30] as [number, number] }
    // Tràn cuối vừa phải (span 36 <= 2*21): kẹp end về 30.
    expect(snapCitationsToSymbols([{ ...base, start: 10, end: 45 }])[0]).toMatchObject({ start: 10, end: 30 })
    // Tràn đầu vừa phải: kẹp start về 10.
    expect(snapCitationsToSymbols([{ ...base, start: 4, end: 30 }])[0]).toMatchObject({ start: 10, end: 30 })
    // Khoảng con nằm trọn trong symbol: giữ nguyên (đã chuẩn, không nới lên cả thân hàm).
    expect(snapCitationsToSymbols([{ ...base, start: 12, end: 18 }])[0]).toMatchObject({ start: 12, end: 18 })
    // Ôm nhiều symbol cố ý (span 327 > 2*18): giữ nguyên.
    expect(snapCitationsToSymbols([{ ...base, start: 100, end: 426, symbolRange: [100, 117] }])[0]).toMatchObject({ start: 100, end: 426 })
    // Không hợp lệ hoặc không có symbol: giữ nguyên.
    expect(snapCitationsToSymbols([{ ...base, start: 10, end: 45, valid: false }])[0]).toMatchObject({ start: 10, end: 45 })
    expect(snapCitationsToSymbols([{ ...base, start: 10, end: 45, symbolRange: null }])[0]).toMatchObject({ start: 10, end: 45 })
  })

  it('AI-02: đường dẫn có dấu cách — trong ngoặc đọc trọn, không ngoặc thì engine xác định lại', async () => {
    expect(parseCitations('[[flow app/service.py:1-2]]')).toEqual([{ raw: '[[flow app/service.py:1-2]]', file: 'flow app/service.py', start: 1, end: 2 }])
    expect(parseCitations('[[ docs/my file.md : 3 – 9 ]]')).toEqual([{ raw: '[[ docs/my file.md : 3 – 9 ]]', file: 'docs/my file.md', start: 3, end: 9 }])
    // Dạng không ngoặc: parser giữ cả cụm có dấu cách, verifyCitations bỏ chữ thừa của câu khi engine xác nhận tệp.
    expect(parseCitations('Xem flow app/service.py:1-2 ngay')).toEqual([{ raw: 'Xem flow app/service.py:1-2', file: 'Xem flow app/service.py', start: 1, end: 2 }])
    const code = vi.fn(async (_p: string, file: string, start: number, end: number) => {
      if (file !== 'flow app/service.py') throw new EngineApiError(404, 'file_not_found', '')
      return { file, start, end, text: 'x', language: null, stale: false }
    })
    expect(await verifyCitations({ code } as unknown as EngineApi, 'p1', 'Xem flow app/service.py:1-2 ngay')).toEqual([
      { raw: 'Xem flow app/service.py:1-2', file: 'flow app/service.py', start: 1, end: 2, valid: true, reason: null, snippet_hash: expect.stringMatching(/^[0-9a-f]{64}$/) }])
    expect(code).toHaveBeenCalledWith('p1', 'flow app/service.py', 1, 2)
  })

  it('M4: chặn trích dẫn vô nghĩa và giới hạn số đường dẫn thử cho mỗi trích dẫn', async () => {
    // Dòng 0 không phải dòng của tệp nào; "/x.ts" là mảnh vụn của tiền tố lạ (uluç/x.ts), không phải đường dẫn dự án.
    expect(parseCitations('file.ts:0')).toEqual([])
    expect(parseCitations('uluç/x.ts:1-2')).toEqual([])
    const code = vi.fn(async (_p: string, file: string, start: number, end: number) => {
      if (file !== 'flow app/service.py') throw new EngineApiError(404, 'file_not_found', '')
      return { file, start, end, text: 'x', language: null, stale: false }
    })
    // Bỏ dần từ đầu: "Theo nhu toi doc trong" là 5 từ trước đường dẫn, vẫn ra đúng tệp trong trần 10 lời gọi.
    const found = await verifyCitations({ code } as unknown as EngineApi, 'p1', 'Theo nhu toi doc trong flow app/service.py:4-7')
    expect(found).toEqual([{ raw: 'Theo nhu toi doc trong flow app/service.py:4-7', file: 'flow app/service.py', start: 4, end: 7, valid: true, reason: null, snippet_hash: expect.stringMatching(/^[0-9a-f]{64}$/) }])
    expect(code.mock.calls.length).toBe(6)
    // Tiền tố dài hơn trần: dừng đúng 10 lời gọi, trả chip khoá (không false chip) thay vì thử vô hạn.
    code.mockClear()
    const long = await verifyCitations({ code } as unknown as EngineApi, 'p1', 'a b c d e f g h i j flow app/service.py:4-7')
    expect(code).toHaveBeenCalledTimes(10)
    expect(long).toEqual([expect.objectContaining({ valid: false, reason: 'file_not_found' })])
  })

  it('N2: tiền tố 6–9 từ vẫn ra chip đã xác minh, quá trần thì khoá (không chip giả)', async () => {
    const code = vi.fn(async (_p: string, file: string, start: number, end: number) => {
      if (file !== 'flow app/service.py') throw new EngineApiError(404, 'file_not_found', '')
      return { file, start, end, text: 'x', language: null, stale: false }
    })
    // 6 và 9 từ tiếng Anh đứng trước đường dẫn: model thật viết câu dài như vậy.
    for (const prefix of ['in this flow the session', 'in this flow the session is stored inside the']) {
      code.mockClear()
      const found = await verifyCitations({ code } as unknown as EngineApi, 'p1', `${prefix} flow app/service.py:4-7`)
      expect(found).toEqual([expect.objectContaining({ file: 'flow app/service.py', valid: true, reason: null })])
      expect(code.mock.calls.length).toBeLessThanOrEqual(10)
    }
    // Trần vẫn chặn bùng nổ: 11 từ thì dừng, trả chip khoá thay vì thử vô hạn.
    code.mockClear()
    const tooLong = await verifyCitations({ code } as unknown as EngineApi, 'p1', 'a b c d e f g h i j k flow app/service.py:4-7')
    expect(code).toHaveBeenCalledTimes(10)
    expect(tooLong).toEqual([expect.objectContaining({ valid: false, reason: 'file_not_found' })])
  })

  it('kiểm chứng: hợp lệ, vượt cuối tệp, tệp không có', async () => {
    const code = vi.fn(async (_p: string, file: string, start: number, end: number) => {
      if (file === 'gone.ts') throw new EngineApiError(404, 'file_not_found', '')
      return { file, start, end: Math.min(end, 60), text: start > 60 ? '' : 'x', language: null, stale: false }
    })
    const c = await verifyCitations({ code } as unknown as EngineApi, 'p1', '[[a.ts:10-20]] [[a.ts:55-95]] [[a.ts:80-95]] [[gone.ts:1-2]]')
    expect(c.map((x) => [x.valid, x.reason])).toEqual([[true, null], [false, 'out_of_range'], [false, 'out_of_range'], [false, 'file_not_found']])
  })

  it('W1.1: verifySymbolRanges kiểm khoảng dòng so với [line_start, line_end] của symbol trong đồ thị', async () => {
    const locate = vi.fn(async (_p: string, file: string, line: number) => ({
      node: {
        id: 'n1', kind: 'function' as const, label: 'createOrder', qualified_name: `${file}:createOrder`,
        language: 'typescript', file, line_start: 10, line_end: 30, is_test: false, origin: 'ast', signature: null, community: null
      }
    }))
    const enriched = await verifySymbolRanges({ locate }, 'p1', [
      { raw: '[[src/orders.ts:12-25]]', file: 'src/orders.ts', start: 12, end: 25, valid: true, reason: null },
      { raw: '[[src/orders.ts:20-45]]', file: 'src/orders.ts', start: 20, end: 45, valid: true, reason: null }
    ])
    expect(enriched[0]).toMatchObject({ symbolMatched: true, symbolLabel: 'createOrder', symbolRange: [10, 30] })
    expect(enriched[1]).toMatchObject({ symbolMatched: false, symbolLabel: 'createOrder', symbolRange: [10, 30] })
  })

  it('W1.1: computeCitationMetrics & evaluateCitations đo Citation Precision/Recall và nhận diện Abstain', async () => {
    const code = vi.fn(async (_p: string, file: string, start: number, end: number) => {
      if (file === 'missing.ts') throw new EngineApiError(404, 'file_not_found', '')
      return { file, start, end, text: 'function pay() {}', language: 'typescript', stale: false }
    })
    const locate = vi.fn(async (_p: string, file: string) => ({
      node: {
        id: 'n1', kind: 'function' as const, label: 'pay', qualified_name: `${file}:pay`,
        language: 'typescript', file, line_start: 10, line_end: 25, is_test: false, origin: 'ast', signature: null, community: null
      }
    }))
    const text = [
      '- Hàm `pay()` xử lý thanh toán trong [[src/pay.ts:12-20]].',
      '- Hàm `refund()` gọi sang cổng ngoài nhưng không kèm trích dẫn.',
      '- Hàm bịa đặt nằm ở [[missing.ts:1-5]] và trỏ lệch dòng ở [[src/pay.ts:15-40]].'
    ].join('\n')
    const { citations, metrics } = await evaluateCitations({ code, locate }, 'p1', text)
    expect(citations).toHaveLength(3)
    expect(metrics.totalCitations).toBe(3)
    expect(metrics.verifiedCount).toBe(1) // chỉ [[src/pay.ts:12-20]] vừa tồn tại vừa khớp khoảng dòng symbol
    expect(metrics.symbolVerifiedCount).toBe(1)
    expect(metrics.symbolMismatches).toEqual(['[[src/pay.ts:15-40]]'])
    expect(metrics.precision).toBeCloseTo(1 / 3, 3)
    expect(metrics.totalClaims).toBe(3)
    expect(metrics.citedClaims).toBe(1)
    expect(metrics.recall).toBeCloseTo(1 / 3, 3)

    // Câu trả lời Abstain không bị phạt precision/recall khi không có trích dẫn.
    const abstain = 'Không đủ bằng chứng trong mã nguồn hiện tại. Đã kiểm tra nút `AuthService` và tệp `src/auth.ts` nhưng chưa có hàm SSO.'
    expect(isAbstentionResponse(abstain)).toBe(true)
    expect(computeCitationMetrics(abstain, [])).toMatchObject({ precision: 1, recall: 1, totalClaims: 0, totalCitations: 0 })
  })

  it('G003 pilot: phát hiện thu hồi tệp hoặc lệch khoảng dòng giữa lúc nhận và lúc bấm trích dẫn', async () => {
    let phase: 'receipt' | 'revoked' | 'shifted' = 'receipt'
    const code = vi.fn(async (_p: string, file: string, start: number, end: number) => {
      if (phase === 'revoked') throw new EngineApiError(404, 'file_not_found', 'revoked')
      if (phase === 'shifted') {
        // Tệp bị rút ngắn dưới khoảng 31-39 -> end < 39 bị coi là out_of_range
        return { file, start, end: 34, text: 'trimmed', language: 'typescript', stale: true }
      }
      return { file, start, end, text: 'confirmPayment() {}', language: 'typescript', stale: false }
    })
    const locate = vi.fn(async (_p: string, file: string) => ({
      node: {
        id: 'orders.controller.ts::confirmPayment#method',
        kind: 'method' as const,
        label: 'confirmPayment',
        qualified_name: `${file}:confirmPayment`,
        language: 'typescript',
        file,
        line_start: phase === 'shifted' ? 40 : 31,
        line_end: phase === 'shifted' ? 48 : 39,
        is_test: false,
        origin: 'ast',
        signature: null,
        community: null
      }
    }))

    const text = 'Route thanh toán gọi `confirmPayment` ở [[src/apps/orders/orders.controller.ts:31-39]].'
    const atReceipt = await evaluateCitations({ code, locate }, 'p1', text)
    expect(atReceipt.citations[0]).toMatchObject({ valid: true, reason: null, symbolMatched: true })

    phase = 'revoked'
    const atRevokedClick = await evaluateCitations({ code, locate }, 'p1', text)
    expect(atRevokedClick.citations[0]).toMatchObject({ valid: false, reason: 'file_not_found' })

    phase = 'shifted'
    const atShiftedClick = await evaluateCitations({ code, locate }, 'p1', text)
    expect(atShiftedClick.citations[0]).toMatchObject({ valid: false, reason: 'out_of_range' })
  })

  it('G003: verifyCitationClick chặn khi thu hồi quyền (forModel 403), đổi nội dung (stale hash) hoặc mất tệp', async () => {
    let snippetText = 'async confirmPayment(id: string) { return this.ordersService.confirmPayment(id); }'
    let mode: 'ok' | 'revoked' | 'missing' | 'short' = 'ok'
    const modelCode = vi.fn(async (_p: string, file: string, start: number, end: number) => {
      if (mode === 'revoked') throw new EngineApiError(403, 'protected_source', 'Nguồn bị loại khỏi phạm vi AI')
      if (mode === 'missing') throw new EngineApiError(404, 'file_not_found', 'Không tìm thấy tệp')
      if (mode === 'short') return { file, start, end: 34, text: 'short', language: 'typescript', stale: true }
      return { file, start, end, text: snippetText, language: 'typescript', stale: false }
    })
    const forModel = vi.fn(() => ({ code: modelCode }))
    const api = { code: vi.fn(), forModel }

    const verified = await verifyCitations({ code: modelCode } as unknown as EngineApi, 'p1', '[[src/apps/orders/orders.controller.ts:31-39]]')
    const citation = verified[0]
    expect(citation.snippet_hash).toMatch(/^[0-9a-f]{64}$/)

    expect(await verifyCitationClick(api, 'p1', citation)).toEqual({ ok: true })
    expect(forModel).toHaveBeenCalled()

    // Sửa nội dung trên đĩa mà vẫn giữ số dòng -> phát hiện stale qua snippet_hash
    snippetText = 'async confirmPayment(id: string) { return null; }'
    expect(await verifyCitationClick(api, 'p1', citation)).toMatchObject({ ok: false, reason: 'stale' })

    // Cắt ngắn dòng -> stale
    mode = 'short'
    expect(await verifyCitationClick(api, 'p1', citation)).toMatchObject({ ok: false, reason: 'stale' })

    // Thu hồi khỏi phạm vi AI -> revoked
    mode = 'revoked'
    expect(await verifyCitationClick(api, 'p1', citation)).toMatchObject({ ok: false, reason: 'revoked' })

    // Mất tệp -> missing
    mode = 'missing'
    expect(await verifyCitationClick(api, 'p1', citation)).toMatchObject({ ok: false, reason: 'missing' })

    // Lỗi bất ngờ (500/ECONNREFUSED/timeout) -> ném lại thay vì ngụy trang thành missing
    const serverErr = new EngineApiError(500, 'internal', 'Lỗi engine nội bộ')
    modelCode.mockRejectedValueOnce(serverErr)
    await expect(verifyCitationClick(api, 'p1', citation)).rejects.toBe(serverErr)
  })

  it('G003: snapCitationsToSymbols xoá snippet_hash khi nắn dòng và refreshCitationHashes băm lại theo khoảng mới', async () => {
    const code = vi.fn(async (_p: string, file: string, start: number, end: number) => ({
      file,
      start,
      end,
      text: `lines:${start}-${end}`,
      language: 'typescript',
      stale: false
    }))
    const initial = await verifyCitations({ code } as unknown as EngineApi, 'p1', '[[src/a.ts:10-45]]')
    const oldHash = initial[0].snippet_hash
    expect(oldHash).toMatch(/^[0-9a-f]{64}$/)

    const snapped = snapCitationsToSymbols([{ ...initial[0], symbolMatched: false, symbolLabel: 'pay', symbolRange: [10, 30] }])
    expect(snapped[0]).toMatchObject({ start: 10, end: 30, snippet_hash: null })

    const refreshed = await refreshCitationHashes({ code }, 'p1', snapped)
    expect(code).toHaveBeenLastCalledWith('p1', 'src/a.ts', 10, 30)
    expect(refreshed[0].snippet_hash).toMatch(/^[0-9a-f]{64}$/)
    expect(refreshed[0].snippet_hash).not.toBe(oldHash)
    expect(await verifyCitationClick({ code }, 'p1', refreshed[0])).toEqual({ ok: true })
  })

  it('G008: verifyCitationClick chặn khi stale không có snippet_hash và giữ đường dẫn gốc khi có Bidi', async () => {
    const code = vi.fn(async (_p: string, file: string, start: number, end: number) => ({
      file,
      start,
      end,
      text: 'function safe() {}',
      language: 'typescript',
      stale: true
    }))
    expect(await verifyCitationClick({ code }, 'p1', {
      file: 'src/\u202Ea.ts',
      start: 1,
      end: 1,
      snippet_hash: null
    })).toMatchObject({ ok: false, reason: 'stale' })
    expect(code).toHaveBeenCalledWith('p1', 'src/\u202Ea.ts', 1, 1)
  })

  it('J03 test_citation_is_not_proof: cùng dòng order.save() hợp lệ vị trí nhưng tách rạch ròi neo vs vai trò và không tự chứng minh nhận định chưa đủ chứng cứ', async () => {
    const snippets: Record<string, string> = {
      'src/orders.ts': 'export async function saveOrder(order) {\n  return await order.save()\n}',
      'src/enrollments.ts': 'export async function createEnrollment(order) {\n  throw new Error("enrollment disabled")\n}',
      'src/orders.spec.ts': 'it("retries callback on timeout", async () => {\n  const retrySpy = vi.fn()\n  expect(retrySpy).toHaveBeenCalled()\n})'
    }
    const code = vi.fn(async (_p: string, file: string, start: number, end: number) => {
      const text = snippets[file]
      if (!text) throw new EngineApiError(404, 'file_not_found', '')
      return { file, start, end, text, language: 'typescript', stale: false }
    })

    const text = [
      '- Hàm gọi `order.save()` để lưu đơn hàng tại [[src/orders.ts:1-3]].',
      '- Dòng `order.save()` tại [[src/orders.ts:1-3]] chứng minh đã ghi danh thành công.',
      '- Test kiểm tra ghi danh thành công tại [[src/orders.spec.ts:1-4]].',
      '- Hàm `createEnrollment()` luôn tạo ghi danh thành công ngay tại [[src/enrollments.ts:1-3]].'
    ].join('\n')

    const evaluated = await evaluateCitations({ code }, 'p1', text)
    expect(evaluated.claims).toHaveLength(4)

    // Nhận định 1: đúng hành vi lưu đơn của order.save() -> neo hợp lệ + ủng hộ
    expect(evaluated.claims[0]).toMatchObject({
      claimId: 'claim-1',
      anchorValid: true,
      lineExists: true,
      claimRole: 'supporting',
      claimSupported: true,
      questionOpen: false
    })

    // Nhận định 2 (test_citation_is_not_proof): cùng dòng order.save() hợp lệ vị trí nhưng KHÔNG chứng minh đã ghi danh
    expect(evaluated.claims[1]).toMatchObject({
      claimId: 'claim-2',
      anchorValid: true,
      lineExists: true,
      claimRole: 'unknown',
      claimSupported: false,
      questionOpen: true
    })

    // Nhận định 3: test chỉ kiểm tra retry/mock -> không chứng minh ghi danh hoàn tất
    expect(evaluated.claims[2]).toMatchObject({
      claimId: 'claim-3',
      anchorValid: true,
      lineExists: true,
      claimSupported: false,
      questionOpen: true
    })

    // Nhận định 4: đoạn mã ném lỗi trái ngược khẳng định -> phản chứng
    expect(evaluated.claims[3]).toMatchObject({
      claimId: 'claim-4',
      anchorValid: true,
      lineExists: true,
      claimRole: 'contradicting',
      claimSupported: false,
      questionOpen: true
    })
  })
})
