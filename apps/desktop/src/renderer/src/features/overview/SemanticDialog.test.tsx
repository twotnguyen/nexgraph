// @vitest-environment jsdom

import type { NexGraphApi } from '@nexgraph/contracts/api'
import type { SemanticChunkProvenance, VectorProvenanceStatus } from '@nexgraph/contracts/semantic-search-types'
import { act, render, screen, waitFor, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import type { ReactNode } from 'react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setLocale, useLocale } from '../../shared/lib/locale'
import { emptySemanticSearchStatus, installNexgraph } from '../../test-utils'
import { SemanticDialog } from './SemanticDialog'

afterEach(() => setLocale('vi'))

/** App thật đăng ký useLocale rồi dựng lại hộp thoại trong render của nó; test lẻ dùng render-prop để giống. */
function LocaleHost({ render }: { render: () => ReactNode }) {
  useLocale()
  return <>{render()}</>
}

const result = { target: 'docs', nodes_added: 4, edges_added: 6, labels: {}, merged: 0, triage: null, errors: [],
  usage: { input_tokens: 1500, output_tokens: 200 },
  chunks: { total: 2, cached: 0, sent: 2, done: 1, failed: 1, skipped_budget: 0 } }
const done = { job_id: 'sem1', project_id: 'p1', kind: 'semantic', state: 'done' as const, files_done: 2, files_total: 2, message: null, result }

describe('SemanticDialog', () => {
  it('đổi ngôn ngữ áp dụng ngay cho tiêu đề và lời đồng ý của hộp thoại đặt tên cụm', async () => {
    installNexgraph()
    render(<LocaleHost render={() => <SemanticDialog projectId="p1" target="labels" onClose={() => {}} />} />)
    expect(await screen.findByRole('heading', { name: 'Đặt tên cụm bằng AI' })).toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Đặt tên cụm bằng AI' })).toBeInTheDocument()
    act(() => setLocale('en'))
    expect(await screen.findByRole('heading', { name: 'Name clusters with AI' })).toBeInTheDocument()
    expect(screen.getByRole('dialog', { name: 'Name clusters with AI' })).toBeInTheDocument()
    expect(screen.getByLabelText(/I agree to send each cluster/)).toBeInTheDocument()
  })

  it('AI tắt mặc định: phải đồng ý mới bật, rồi xem ước tính và chạy', async () => {
    const { api } = installNexgraph({ index: { status: vi.fn(async () => done) } })
    render(<SemanticDialog projectId="p1" onClose={() => {}} />)
    const enable = await screen.findByRole('button', { name: 'Bật AI cho dự án' })
    expect(enable).toBeDisabled()
    expect(api.semantic.estimate).not.toHaveBeenCalled()
    await userEvent.click(screen.getByLabelText(/Engine gọi trực tiếp/))
    await userEvent.click(screen.getByLabelText(/Tôi đồng ý/))
    await userEvent.click(enable)
    expect(api.semantic.setSettings).toHaveBeenCalledWith('p1', { enabled: true, transport: 'direct', model: null })
    expect(await screen.findByText('1 tệp · 1 khối (0 khối đã có sẵn kết quả)')).toBeInTheDocument()
    expect(screen.getByText('Model: openai / gpt-test')).toBeInTheDocument()
    expect(api.semantic.estimate).toHaveBeenCalledWith('p1', 'docs', false)
    await userEvent.click(screen.getByRole('button', { name: 'Đồng ý và chạy' }))
    expect(api.semantic.start).toHaveBeenCalledWith('p1', 'docs', undefined, false)
    expect(await screen.findByText('Xong: thêm 4 node, 6 quan hệ suy luận bởi AI.')).toBeInTheDocument()
    expect(screen.getByText(/1 khối lỗi/)).toBeInTheDocument()
    expect(screen.getByText(/Đã dùng 1\.500 token đầu vào/)).toBeInTheDocument()
  })

  it('AI-08: Gộp khái niệm trùng chạy được khi chưa bật AI, không bắt đồng ý', async () => {
    const merged = { ...done, result: { ...result, target: 'dedup', merged: 3 } }
    const { api } = installNexgraph({ index: { status: vi.fn(async () => merged) } })
    render(<SemanticDialog projectId="p1" onClose={() => {}} />)
    await userEvent.click(await screen.findByLabelText(/Gộp khái niệm trùng/))
    expect(screen.queryByRole('button', { name: 'Bật AI cho dự án' })).not.toBeInTheDocument()
    expect(screen.queryByLabelText(/Tôi đồng ý/)).not.toBeInTheDocument()
    expect(screen.getByText('Không gửi gì: chạy trên máy.')).toBeInTheDocument()
    const run = screen.getByRole('button', { name: 'Chạy gộp trên máy' })
    expect(run).toBeEnabled()
    await userEvent.click(run)
    expect(api.semantic.start).toHaveBeenCalledWith('p1', 'dedup', undefined, false)
    expect(await screen.findByText('Xong: gộp 3 khái niệm trùng.')).toBeInTheDocument()
  })

  it('nút Đặt tên cụm chạy target labels', async () => {
    const labels = { ...done, result: { ...result, target: 'labels', labels: { 1: 'Thanh toán', 2: 'Kho' } } }
    const { api } = installNexgraph({
      index: { status: vi.fn(async () => labels) },
      semantic: { getSettings: vi.fn(async () => ({ enabled: true, transport: 'app' as const, model: 'openai / gpt-test' })) }
    })
    render(<SemanticDialog projectId="p1" target="labels" onClose={() => {}} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Đồng ý và chạy' }))
    expect(api.semantic.estimate).toHaveBeenCalledWith('p1', 'labels', false)
    expect(api.semantic.start).toHaveBeenCalledWith('p1', 'labels', undefined, false)
    expect(await screen.findByText('Xong: đặt tên 2 cụm.')).toBeInTheDocument()
  })

  it('xếp hạng pull request: hiện thứ tự và việc cần làm do AI đề xuất', async () => {
    const triage = { ...done, result: { ...result, target: 'pr_triage', triage: [{ number: 8, priority: 1, action: 'Review ngay.' }] } }
    const { api } = installNexgraph({
      index: { status: vi.fn(async () => triage) },
      semantic: { getSettings: vi.fn(async () => ({ enabled: true, transport: 'app' as const, model: 'openai / gpt-test' })) }
    })
    render(<SemanticDialog projectId="p1" target="pr_triage" onClose={() => {}} />)
    expect(await screen.findByRole('dialog', { name: 'Xếp hạng pull request bằng AI' })).toBeInTheDocument()
    await userEvent.click(await screen.findByRole('button', { name: 'Đồng ý và chạy' }))
    expect(api.semantic.start).toHaveBeenCalledWith('p1', 'pr_triage', undefined, false)
    expect(await screen.findByText('#8 · ưu tiên 1: Review ngay.')).toBeInTheDocument()
  })

  it('không có tài liệu thì không cho chạy', async () => {
    installNexgraph({ semantic: {
      getSettings: vi.fn(async () => ({ enabled: true, transport: 'app' as const, model: 'm' })),
      estimate: vi.fn(async () => ({ files: [], chunks: 0, cached_chunks: 0, input_tokens: 0, output_tokens: 0 })) } })
    render(<SemanticDialog projectId="p1" onClose={() => {}} />)
    expect(await screen.findByText(/Bật "Gồm tài liệu"/)).toBeInTheDocument()
    expect(screen.getByRole('button', { name: 'Đồng ý và chạy' })).toBeDisabled()
  })
})

describe('SemanticDialog — sửa sau kiểm thử', () => {
  it('hiện model sẽ dùng thật và chặn chạy khi model khác lúc đồng ý', async () => {
    const { api } = installNexgraph({ semantic: {
      getSettings: vi.fn(async () => ({ enabled: true, transport: 'app' as const, model: 'openai / gpt-cu' })),
      estimate: vi.fn(async () => ({ files: ['README.md'], chunks: 1, cached_chunks: 0, input_tokens: 10, output_tokens: 5, model: 'google / gemini-moi' })) } })
    render(<SemanticDialog projectId="p1" onClose={() => {}} />)
    expect(await screen.findByText('Model: google / gemini-moi')).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveTextContent('google / gemini-moi')
    expect(screen.getByRole('button', { name: 'Đồng ý và chạy' })).toBeDisabled()
    await userEvent.click(screen.getByRole('button', { name: 'Đồng ý dùng model mới' }))
    expect(api.semantic.setSettings).toHaveBeenCalledWith('p1', { enabled: true, transport: 'app', model: null })
  })

  it('M2: dedup khi AI đang bật vẫn là nút chạy trên máy, không phải "Đồng ý và chạy"', async () => {
    installNexgraph({ semantic: {
      getSettings: vi.fn(async () => ({ enabled: true, transport: 'app' as const, model: 'openai / gpt-test' })) } })
    render(<SemanticDialog projectId="p1" onClose={() => {}} />)
    await userEvent.click(await screen.findByLabelText(/Gộp khái niệm trùng/))
    expect(screen.getByText('Không gửi gì: chạy trên máy.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: 'Đồng ý và chạy' })).not.toBeInTheDocument()
    expect(await screen.findByRole('button', { name: 'Chạy gộp trên máy' })).toBeEnabled()
  })

  it('câu đồng ý nêu đúng thứ gửi đi theo target', async () => {
    installNexgraph()
    render(<SemanticDialog projectId="p1" target="labels" onClose={() => {}} />)
    expect(await screen.findByLabelText(/tên symbol và tên tệp của từng cụm/)).toBeInTheDocument()
  })

  it('ảnh: nêu rõ sẽ gửi ảnh; chạy lại không dùng cache', async () => {
    const { api } = installNexgraph({ semantic: {
      getSettings: vi.fn(async () => ({ enabled: true, transport: 'app' as const, model: 'openai / gpt-test' })) } })
    render(<SemanticDialog projectId="p1" onClose={() => {}} />)
    await userEvent.click(await screen.findByLabelText(/Ảnh \(cần model/))
    expect(screen.getByText('Sẽ gửi: các tệp ảnh của dự án.')).toBeInTheDocument()
    await userEvent.click(screen.getByLabelText('Chạy lại, không dùng kết quả đã lưu'))
    expect(api.semantic.estimate).toHaveBeenLastCalledWith('p1', 'images', true)
    await screen.findByText('Model: openai / gpt-test')
    await userEvent.click(screen.getByRole('button', { name: 'Đồng ý và chạy' }))
    expect(api.semantic.start).toHaveBeenCalledWith('p1', 'images', undefined, true)
  })

  it('đường A: engine trả usage 0 thì hiện token main đếm qua semantic.usage', async () => {
    const zero = { ...done, result: { ...result, usage: { input_tokens: 0, output_tokens: 0 } } }
    const { api } = installNexgraph({
      index: { status: vi.fn(async () => zero) },
      semantic: {
        getSettings: vi.fn(async () => ({ enabled: true, transport: 'app' as const, model: 'openai / gpt-test' })),
        usage: vi.fn(async () => ({ input_tokens: 240, output_tokens: 60 }))
      }
    })
    render(<SemanticDialog projectId="p1" onClose={() => {}} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Đồng ý và chạy' }))
    expect(api.semantic.usage).toHaveBeenCalledWith('sem1')
    expect(await screen.findByText('Đã dùng 240 token đầu vào, 60 token đầu ra.')).toBeInTheDocument()
  })

  it('đường B: engine đã có usage thì không hỏi main', async () => {
    const { api } = installNexgraph({
      index: { status: vi.fn(async () => done) },
      semantic: { getSettings: vi.fn(async () => ({ enabled: true, transport: 'app' as const, model: 'openai / gpt-test' })) }
    })
    render(<SemanticDialog projectId="p1" onClose={() => {}} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Đồng ý và chạy' }))
    expect(await screen.findByText(/Đã dùng 1\.500 token đầu vào/)).toBeInTheDocument()
    expect(api.semantic.usage).not.toHaveBeenCalled()
  })

  it('CH-19: chọn giao thức REST trực tiếp (Anthropic/Gemini) cả trước và sau khi bật DirectTransport', async () => {
    const setSettings = vi.fn(async (_pid: string, next) => ({ ...next, model: 'claude-3-7' }))
    const { api } = installNexgraph({ semantic: { setSettings } })
    render(<SemanticDialog projectId="p1" onClose={() => {}} />)

    await userEvent.click(await screen.findByLabelText(/Engine gọi trực tiếp/))
    const protoSelect = screen.getByRole('combobox', { name: 'Giao thức REST trực tiếp' })
    expect(protoSelect).toHaveValue('openai_compat')
    await userEvent.selectOptions(protoSelect, 'anthropic')
    await userEvent.click(screen.getByLabelText(/Tôi đồng ý/))
    await userEvent.click(screen.getByRole('button', { name: 'Bật AI cho dự án' }))
    expect(api.semantic.setSettings).toHaveBeenCalledWith('p1', {
      enabled: true, transport: 'direct', model: null, provider: 'anthropic'
    })

    const postSelect = await screen.findByRole('combobox', { name: 'Giao thức REST trực tiếp' })
    await userEvent.selectOptions(postSelect, 'gemini')
    expect(api.semantic.setSettings).toHaveBeenLastCalledWith('p1', {
      enabled: true, transport: 'direct', model: 'claude-3-7', provider: 'gemini'
    })
  })
})

describe('SemanticDialog — ngữ nghĩa mã nguồn opt-in (W3.6)', () => {
  it('lưu chế độ + đồng ý riêng qua setSettings và truyền opts vào estimate khi đã bật', async () => {
    const { api } = installNexgraph({
      semantic: {
        getSettings: vi.fn(async () => ({
          enabled: true, transport: 'app' as const, model: 'openai / gpt-test',
          codeSemanticMode: 'cloud_skeleton' as const, codeSemanticConsent: true
        }))
      }
    })
    render(<SemanticDialog projectId="p1" onClose={() => {}} />)
    const modeSelect = await screen.findByRole('combobox', { name: 'Chế độ ngữ nghĩa mã nguồn' })
    expect(modeSelect).toHaveValue('cloud_skeleton')
    expect((screen.getByLabelText(/Đồng ý gửi ngữ nghĩa mã nguồn/) as HTMLInputElement).checked).toBe(true)
    // `estimate` được gọi trong useEffect, có thể chạy sau khi ô chọn đã hiện.
    await waitFor(() => expect(api.semantic.estimate).toHaveBeenCalledWith('p1', 'docs', false, { codeSemanticMode: 'cloud_skeleton', codeSemanticConsent: true }))

    await userEvent.selectOptions(modeSelect, 'local_full')
    await userEvent.click(screen.getByRole('button', { name: 'Lưu chế độ ngữ nghĩa mã nguồn' }))
    expect(api.semantic.setSettings).toHaveBeenCalledWith('p1', expect.objectContaining({
      codeSemanticMode: 'local_full', codeSemanticConsent: true
    }))
    expect(await screen.findByText('Đã lưu chế độ ngữ nghĩa mã nguồn.')).toBeInTheDocument()
  })

  it('mặc định off/chưa đồng ý, ô đồng ý bị khoá', async () => {
    installNexgraph()
    render(<SemanticDialog projectId="p1" onClose={() => {}} />)
    const modeSelect = await screen.findByRole('combobox', { name: 'Chế độ ngữ nghĩa mã nguồn' })
    expect(modeSelect).toHaveValue('off')
    expect((screen.getByLabelText(/Đồng ý gửi ngữ nghĩa mã nguồn/) as HTMLInputElement).checked).toBe(false)
  })
})

describe('SemanticDialog — G024 D07 thanh tra chỉ mục vector & provenance', () => {
  it('hiển thị model unfolded (chieu), danh sách chunk có line_start..line_end, overlap và chi tiết khi bấm', async () => {
    const chunks: SemanticChunkProvenance[] = [
      {
        node_id: 'src/pay.py::charge#function',
        model: 'intfloat/multilingual-e5-small',
        encoder_version: 'onnx-int8-v1',
        dim: 384,
        line_start: 10,
        line_end: 28,
        file_hash: 'aaaa1111bbbb2222cccc3333dddd4444eeee5555ffff66667777888899990000',
        provenance_status: 'verified',
        token_count: 142,
        overlap_range: [24, 28]
      },
      {
        node_id: 'src/legacy.py::old_fn#function',
        model: 'intfloat/multilingual-e5-small',
        encoder_version: null,
        dim: 384,
        line_start: null,
        line_end: null,
        file_hash: null,
        provenance_status: 'unverified'
      }
    ]
    const status = vi.fn(async () => emptySemanticSearchStatus({
      enabled: true,
      available: true,
      model: {
        ...emptySemanticSearchStatus().model,
        id: 'multilingual-e5-small',
        unfolded_name: 'intfloat/multilingual-e5-small',
        encoder_version: 'onnx-int8-v1',
        dim: 384,
        installed: true,
        verified: true
      },
      index: {
        ...emptySemanticSearchStatus().index,
        state: 'done',
        model: 'multilingual-e5-small',
        embedded: 2,
        total: 2,
        done: 2,
        schema_version: 2,
        index_fingerprint: 'fp-v2-abcdef123456',
        unverified_count: 1
      }
    }))
    const chunksFn = vi.fn(async () => ({
      chunks,
      unfolded_name: 'intfloat/multilingual-e5-small',
      dim: 384,
      schema_version: 2,
      unverified_count: 1
    }))

    installNexgraph({
      semanticSearch: {
        status,
        chunks: chunksFn
      } as Partial<NexGraphApi['semanticSearch']>
    })

    const user = userEvent.setup()
    render(<SemanticDialog projectId="p1" onClose={() => {}} />)

    const inspector = await screen.findByTestId('semantic-vector-inspector')
    expect(inspector).toHaveTextContent('Model gốc (unfolded): intfloat/multilingual-e5-small')
    expect(inspector).toHaveTextContent('chiều: 384')
    expect(inspector).toHaveTextContent('Dòng 10..28')
    expect(inspector).toHaveTextContent('giao nhau 24..28')
    expect(inspector).toHaveTextContent('142 token')
    expect(inspector).toHaveTextContent('Thiếu offset dòng')

    await user.click(screen.getByRole('button', { name: /src\/pay\.py::charge#function/ }))
    const detail = await screen.findByTestId('semantic-chunk-detail')
    expect(detail).toHaveTextContent('aaaa1111bbbb2222')
    expect(detail).toHaveTextContent('onnx-int8-v1')
  })

  it('kho v1 cũ thiếu provenance tách rõ trạng thái unverified, không báo lỗi giả hay từ chối mở', async () => {
    const legacyChunks: SemanticChunkProvenance[] = [
      {
        node_id: 'docs/guide.md::intro#document',
        model: 'multilingual-e5-small',
        encoder_version: null,
        dim: 384,
        line_start: 1,
        line_end: null,
        file_hash: null,
        provenance_status: 'unverified'
      },
      {
        node_id: 'src/deleted.py::gone#function',
        model: 'multilingual-e5-small',
        encoder_version: null,
        dim: 384,
        line_start: 5,
        line_end: 12,
        file_hash: null,
        provenance_status: 'orphaned'
      },
      {
        node_id: 'src/other.py::fn#function',
        model: 'other-encoder',
        encoder_version: 'v0',
        dim: 768,
        line_start: 1,
        line_end: 9,
        file_hash: '1111',
        provenance_status: 'incompatible_encoder'
      }
    ]
    installNexgraph({
      semanticSearch: {
        status: vi.fn(async () => emptySemanticSearchStatus({
          enabled: true,
          available: true,
          model: { ...emptySemanticSearchStatus().model, unfolded_name: 'Xenova/multilingual-e5-small', dim: 384 },
          index: {
            ...emptySemanticSearchStatus().index,
            state: 'done',
            embedded: 3,
            total: 3,
            done: 3,
            schema_version: 1,
            unverified_count: 1,
            orphaned_count: 1,
            incompatible_count: 1
          }
        })),
        chunks: vi.fn(async () => ({ chunks: legacyChunks, schema_version: 1, unverified_count: 1, orphaned_count: 1, incompatible_count: 1 }))
      } as Partial<NexGraphApi['semanticSearch']>
    })

    const user = userEvent.setup()
    render(<SemanticDialog projectId="p1" onClose={() => {}} />)

    const unverifiedNotice = await screen.findByTestId('semantic-unverified-notice')
    expect(unverifiedNotice).toHaveTextContent('unverified')
    expect(unverifiedNotice).toHaveTextContent('không từ chối mở')
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()

    const inspector = screen.getByTestId('semantic-vector-inspector')
    expect(inspector).toHaveTextContent('Schema kho vector: v1')
    expect(inspector).toHaveTextContent('unverified: 1')
    expect(inspector).toHaveTextContent('orphaned: 1')
    expect(inspector).toHaveTextContent('incompatible: 1')
    expect(inspector).toHaveTextContent('Dòng 1..—')

    await user.click(screen.getByRole('button', { name: 'unverified' }))
    expect(screen.getByText('docs/guide.md::intro#document')).toBeInTheDocument()
    expect(screen.queryByText('src/deleted.py::gone#function')).not.toBeInTheDocument()
  })

  it('truyền offset/status khi lọc và phân trang chunk, hỗ trợ payload items từ engine', async () => {
    const page1: SemanticChunkProvenance = {
      node_id: 'src/a.py::fn_a#function',
      model: 'intfloat/multilingual-e5-small',
      encoder_version: 'onnx-v1',
      dim: 384,
      line_start: 1,
      line_end: 10,
      file_hash: 'aaaa',
      provenance_status: 'verified'
    }
    const page2: SemanticChunkProvenance = {
      ...page1,
      node_id: 'src/b.py::fn_b#function',
      provenance_status: 'unverified'
    }
    const chunksFn = vi.fn(async (_pid: string, opts?: { limit?: number; offset?: number; status?: VectorProvenanceStatus }) => {
      if (opts?.status === 'unverified') {
        return { items: [page2], total: 1, schema_version: 2, unverified_count: 1 }
      }
      if ((opts?.offset ?? 0) >= 50) {
        return { items: [page2], total: 51, schema_version: 2, unverified_count: 1 }
      }
      return { items: [page1], total: 51, schema_version: 2, unverified_count: 1 }
    })

    installNexgraph({
      semanticSearch: {
        status: vi.fn(async () => emptySemanticSearchStatus({
          enabled: true,
          available: true,
          model: { ...emptySemanticSearchStatus().model, unfolded_name: 'intfloat/multilingual-e5-small', dim: 384 },
          index: { ...emptySemanticSearchStatus().index, state: 'done', embedded: 51, total: 51, done: 51, schema_version: 2, unverified_count: 1 }
        })),
        chunks: chunksFn
      } as unknown as Partial<NexGraphApi['semanticSearch']>
    })

    const user = userEvent.setup()
    render(<SemanticDialog projectId="p1" onClose={() => {}} />)
    expect(await screen.findByText('src/a.py::fn_a#function')).toBeInTheDocument()
    expect(chunksFn).toHaveBeenCalledWith('p1', { limit: 50, offset: 0 })

    await user.click(screen.getByRole('button', { name: 'Chunk sau' }))
    await waitFor(() => expect(chunksFn).toHaveBeenCalledWith('p1', { limit: 50, offset: 50 }))
    expect(await screen.findByText('src/b.py::fn_b#function')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'unverified' }))
    await waitFor(() => expect(chunksFn).toHaveBeenCalledWith('p1', { limit: 50, offset: 0, status: 'unverified' }))
  })

  it('SH-BUG-6: hỗ trợ nút đóng × trên header và phím Escape để đóng hộp thoại', async () => {
    installNexgraph()
    const onClose = vi.fn()
    const user = userEvent.setup()
    render(<SemanticDialog projectId="p1" onClose={onClose} />)
    const dialog = await screen.findByRole('dialog')
    const [headerClose] = within(dialog).getAllByRole('button', { name: 'Đóng' })
    await user.click(headerClose)
    expect(onClose).toHaveBeenCalledTimes(1)

    await user.keyboard('{Escape}')
    expect(onClose).toHaveBeenCalledTimes(2)
  })
})
