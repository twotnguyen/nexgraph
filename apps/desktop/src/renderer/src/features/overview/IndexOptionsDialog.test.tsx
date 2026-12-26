// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { installNexgraph } from '../../test-utils'
import { IndexOptionsDialog } from './IndexOptionsDialog'

describe('IndexOptionsDialog', () => {
  it('mặc định: số tiến trình tự chọn, không index lại từ đầu, không gồm tệp cấu hình', async () => {
    installNexgraph()
    const onSubmit = vi.fn()
    render(<IndexOptionsDialog projectId="p1" onSubmit={onSubmit} onClose={() => {}} />)
    await userEvent.click(screen.getByRole('button', { name: 'Index lại với tuỳ chọn này' }))
    expect(onSubmit).toHaveBeenCalledWith({ exclude: [], includeDocs: false, includeMedia: false, includeImages: false, includeConfig: false, graphifyCompat: false, force: false,
      sources: { postgres: false, cargo: false, manifests: false, scipFiles: [], mcpFiles: [] } })
  })

  it('gửi số tiến trình, index lại từ đầu và tệp cấu hình khi người dùng chọn', async () => {
    installNexgraph()
    const onSubmit = vi.fn()
    render(<IndexOptionsDialog projectId="p1" onSubmit={onSubmit} onClose={() => {}} />)
    await userEvent.type(screen.getByRole('spinbutton', { name: 'Số tiến trình' }), '2')
    await userEvent.click(screen.getByRole('checkbox', { name: /Index lại từ đầu/ }))
    await userEvent.click(screen.getByRole('checkbox', { name: /Chế độ tương thích đa ngôn ngữ/ }))
    await userEvent.click(screen.getByRole('checkbox', { name: /Tệp cấu hình/ }))
    await userEvent.click(screen.getByRole('checkbox', { name: /Gồm ảnh cục bộ/ }))
    await userEvent.click(screen.getByRole('button', { name: 'Index lại với tuỳ chọn này' }))
    expect(onSubmit).toHaveBeenCalledWith({ exclude: [], includeDocs: false, includeMedia: false, includeImages: true, includeConfig: true, graphifyCompat: true, force: true, workers: 2,
      sources: { postgres: false, cargo: false, manifests: false, scipFiles: [], mcpFiles: [] } })
  })

  it('chọn SCIP trình biên dịch thì gửi precisionMode=scip; mặc định là Chuẩn Tree-sitter', async () => {
    installNexgraph()
    const onSubmit = vi.fn()
    render(<IndexOptionsDialog projectId="p1" onSubmit={onSubmit} onClose={() => {}} />)
    expect(screen.getByRole('radio', { name: /Chuẩn \(Tree-sitter\)/ })).toBeChecked()
    await userEvent.click(screen.getByRole('radio', { name: /SCIP/ }))
    expect(screen.getByRole('radio', { name: /SCIP/ })).toBeChecked()
    await userEvent.click(screen.getByRole('button', { name: 'Index lại với tuỳ chọn này' }))
    expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ precisionMode: 'scip' }))
  })

  it('mở hộp thoại thì hiện lại lựa chọn đã lưu của dự án (A3 #7)', async () => {
    installNexgraph({ index: { options: vi.fn(async () => ({ exclude: ['dist/'], includeDocs: true, includeMedia: false, includeImages: true, includeConfig: true, graphifyCompat: true, workers: 3 })) } })
    render(<IndexOptionsDialog projectId="p1" onSubmit={vi.fn()} onClose={() => {}} />)
    expect(await screen.findByRole('checkbox', { name: /Gồm tài liệu/ })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /Gồm ảnh cục bộ/ })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /Tệp cấu hình/ })).toBeChecked()
    expect(screen.getByRole('checkbox', { name: /Chế độ tương thích đa ngôn ngữ/ })).toBeChecked()
    expect(screen.getByRole('textbox', { name: 'Mẫu bỏ qua' })).toHaveValue('dist/')
    expect(screen.getByRole('spinbutton', { name: 'Số tiến trình' })).toHaveValue(3)
  })

  it('dữ liệu sai kiểu không làm mất lựa chọn đúng và hộp thoại không ném (review-50 M2)', async () => {
    installNexgraph({ index: { options: vi.fn(async () => ({ includeDocs: true, exclude: 'notarray', workers: 'abc' } as never)) } })
    render(<IndexOptionsDialog projectId="p1" onSubmit={vi.fn()} onClose={() => {}} />)
    expect(await screen.findByRole('checkbox', { name: /Gồm tài liệu/ })).toBeChecked()
    expect(screen.getByRole('textbox', { name: 'Mẫu bỏ qua' })).toHaveValue('')
    expect(screen.getByRole('spinbutton', { name: 'Số tiến trình' })).toHaveValue(null)
  })

  it('chỉ dẫn ánh xạ đuôi tệp qua .graphifyrc', () => {
    installNexgraph()
    render(<IndexOptionsDialog projectId="p1" onSubmit={() => {}} onClose={() => {}} />)
    expect(screen.getByText(/\.graphifyrc/)).toBeInTheDocument()
  })

  describe('Nguồn bổ sung (W11)', () => {
    it('bật Cargo và thêm tệp SCIP qua hộp chọn tệp thì gửi sources', async () => {
      installNexgraph({ indexSources: { pickFile: vi.fn(async () => '/Đồ án/index.scip.json') } })
      const onSubmit = vi.fn()
      render(<IndexOptionsDialog projectId="p1" onSubmit={onSubmit} onClose={() => {}} />)
      await userEvent.click(screen.getByText('Nguồn bổ sung (nâng cao)'))
      await userEvent.click(screen.getByRole('checkbox', { name: /Cargo workspace/ }))
      await userEvent.click(screen.getByRole('button', { name: /Thêm tệp SCIP/ }))
      expect(screen.getByRole('textbox', { name: /Tệp SCIP/ })).toHaveValue('/Đồ án/index.scip.json')
      await userEvent.click(screen.getByRole('button', { name: 'Index lại với tuỳ chọn này' }))
      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
        sources: { postgres: false, cargo: true, manifests: false, scipFiles: ['/Đồ án/index.scip.json'], mcpFiles: [] }
      }))
    })

    it('DSN gửi thẳng xuống main, không nằm trong tuỳ chọn index', async () => {
      const { api } = installNexgraph({ engine: { tools: vi.fn(async () => ({ psycopg: true })) } })
      const onSubmit = vi.fn()
      render(<IndexOptionsDialog projectId="p1" onSubmit={onSubmit} onClose={() => {}} />)
      await userEvent.click(screen.getByText('Nguồn bổ sung (nâng cao)'))
      await userEvent.click(await screen.findByRole('checkbox', { name: /PostgreSQL/ }))
      const submit = screen.getByRole('button', { name: 'Index lại với tuỳ chọn này' })
      expect(submit).toBeDisabled()
      await userEvent.type(screen.getByLabelText(/Chuỗi kết nối/), 'postgresql://u:pw@h/db')
      await userEvent.click(submit)
      expect(api.indexSources.saveDsn).toHaveBeenCalledWith('p1', 'postgresql://u:pw@h/db')
      expect(JSON.stringify(onSubmit.mock.calls)).not.toContain('pw@h')
      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ sources: expect.objectContaining({ postgres: true }) }))
    })

    it('hiện lại nguồn đã nhớ của dự án', async () => {
      installNexgraph({ indexSources: { remembered: vi.fn(async () => ({ cargo: true, mcpFiles: ['/a/.mcp.json'] })) } })
      render(<IndexOptionsDialog projectId="p1" onSubmit={() => {}} onClose={() => {}} />)
      expect(await screen.findByRole('checkbox', { name: /Cargo workspace/ })).toBeChecked()
      expect(screen.getByRole('textbox', { name: /Tệp cấu hình MCP/ })).toHaveValue('/a/.mcp.json')
    })

    it('lưu DSN lỗi thì báo lỗi và không index', async () => {
      installNexgraph({ engine: { tools: vi.fn(async () => ({ psycopg: true })) },
        indexSources: { saveDsn: vi.fn(async () => { throw new Error('no_keychain') }) } })
      const onSubmit = vi.fn()
      render(<IndexOptionsDialog projectId="p1" onSubmit={onSubmit} onClose={() => {}} />)
      await userEvent.click(await screen.findByRole('checkbox', { name: /PostgreSQL/ }))
      const dsn = screen.getByLabelText(/Chuỗi kết nối/)
      expect(dsn).toHaveAttribute('placeholder', 'postgresql://user@host:5432/db')
      await userEvent.type(dsn, 'host=h')
      await userEvent.click(screen.getByRole('button', { name: 'Index lại với tuỳ chọn này' }))
      expect(await screen.findByRole('alert')).toHaveTextContent('Không lưu được chuỗi kết nối')
      expect(onSubmit).not.toHaveBeenCalled()
    })

    it('thiếu psycopg thì khoá PostgreSQL', async () => {
      installNexgraph({ engine: { tools: vi.fn(async () => ({ psycopg: false })) } })
      render(<IndexOptionsDialog projectId="p1" onSubmit={() => {}} onClose={() => {}} />)
      await userEvent.click(screen.getByText('Nguồn bổ sung (nâng cao)'))
      expect(await screen.findByText(/Cần cài psycopg/)).toBeInTheDocument()
      expect(screen.getByRole('checkbox', { name: /PostgreSQL/ })).toBeDisabled()
    })
  })

  describe('Wave 1: tools, unreadable paths, Whisper, Watcher và .graphifyrc', () => {
    it('hiển thị trạng thái gws, yt_dlp và cảnh báo unreadable_paths', async () => {
      installNexgraph({
        engine: { tools: vi.fn(async () => ({ ffmpeg: true, faster_whisper: true, git: true, gh: true, gws: true, yt_dlp: false })) }
      })
      render(<IndexOptionsDialog projectId="p1" unreadablePaths={['secret/locked.py', 'private/key.pem']} onSubmit={() => {}} onClose={() => {}} />)
      expect(await screen.findByText(/Google Workspace CLI \(gws\): Sẵn sàng/)).toBeInTheDocument()
      expect(screen.getByText(/Thiếu yt-dlp/)).toBeInTheDocument()
      expect(screen.getByText(/2 mục không đọc được trong lần lập chỉ mục gần nhất/)).toBeInTheDocument()
      expect(screen.getByText('secret/locked.py')).toBeInTheDocument()
      expect(screen.getByText('private/key.pem')).toBeInTheDocument()
    })

    it('chọn Whisper model On-Demand, tải model và gửi whisperModel khi lập chỉ mục', async () => {
      const listWhisperModels = vi.fn(async () => [
        { name: 'small' as const, sizeMb: 465, bundled: true, installed: true, isDefault: true, path: '/models/small', sha256: 's', downloadable: false },
        { name: 'base' as const, sizeMb: 145, bundled: false, installed: true, isDefault: false, path: '/models/base', sha256: 'b', downloadable: true },
        { name: 'tiny' as const, sizeMb: 75, bundled: false, installed: true, isDefault: false, path: '/models/tiny', sha256: 't', downloadable: true },
        { name: 'medium' as const, sizeMb: 1500, bundled: false, installed: false, isDefault: false, path: null, sha256: 'm', downloadable: true },
        { name: 'large-v3' as const, sizeMb: 3000, bundled: false, installed: false, isDefault: false, path: null, sha256: 'l', downloadable: true }
      ])
      const downloadWhisperModel = vi.fn(async () => ({
        name: 'medium' as const, sizeMb: 1500, bundled: false, installed: true, isDefault: false, path: '/models/medium', sha256: 'abc', downloadable: true
      }))
      installNexgraph({ index: { listWhisperModels, downloadWhisperModel } })
      const onSubmit = vi.fn()
      render(<IndexOptionsDialog projectId="p1" onSubmit={onSubmit} onClose={() => {}} />)

      const select = await screen.findByRole('combobox', { name: 'Model Whisper' })
      expect(select).toHaveValue('small')
      await userEvent.selectOptions(select, 'medium')
      const downloadBtn = await screen.findByRole('button', { name: /Tải On-Demand/ })
      await userEvent.click(downloadBtn)
      expect(downloadWhisperModel).toHaveBeenCalledWith('medium')
      expect(await screen.findByText('Đã tải sẵn model Whisper medium.')).toBeInTheDocument()

      await userEvent.click(screen.getByRole('button', { name: 'Index lại với tuỳ chọn này' }))
      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({ whisperModel: 'medium' }))
    })

    it('bật/tắt File Watcher gọi watch.setPaused và cập nhật trạng thái', async () => {
      const setPaused = vi.fn(async (_pid: string, paused: boolean) => ({ watching: !paused, paused }))
      installNexgraph({ watch: { status: vi.fn(async () => ({ watching: true, paused: false })), setPaused } })
      render(<IndexOptionsDialog projectId="p1" onSubmit={() => {}} onClose={() => {}} />)
      const sw = await screen.findByRole('switch', { name: /File Watcher/ })
      expect(sw).toHaveAttribute('aria-checked', 'true')
      await userEvent.click(sw)
      expect(setPaused).toHaveBeenCalledWith('p1', true)
      expect(await screen.findByText('(Đang tạm dừng)')).toBeInTheDocument()
      expect(sw).toHaveAttribute('aria-checked', 'false')
    })

    it('trình chỉnh sửa .graphifyrc đọc và lưu đủ 5 khoá cấu hình', async () => {
      const readGraphifyRc = vi.fn(async () => ({
        languages: { inc: 'php' },
        viz_node_limit: 4000,
        query_budget: 2500,
        query_depth: 3,
        demote_docs: true
      }))
      const writeGraphifyRc = vi.fn(async (_pid: string, cfg) => cfg)
      installNexgraph({ index: { readGraphifyRc, writeGraphifyRc } })
      render(<IndexOptionsDialog projectId="p1" onSubmit={() => {}} onClose={() => {}} />)

      await userEvent.click(screen.getByRole('button', { name: 'Chỉnh sửa cấu hình ngôn ngữ & truy vấn…' }))
      expect(await screen.findByRole('region', { name: /Trình chỉnh sửa cấu hình \.graphifyrc/ })).toBeInTheDocument()
      expect(readGraphifyRc).toHaveBeenCalledWith('p1')
      expect(screen.getByLabelText('Đuôi tệp')).toHaveValue('inc')
      expect(screen.getByLabelText('Ngôn ngữ')).toHaveValue('php')
      expect(screen.getByLabelText('Giới hạn nút hiển thị')).toHaveValue(4000)

      await userEvent.click(screen.getByRole('button', { name: '+ Thêm đuôi tệp' }))
      const extInputs = screen.getAllByLabelText('Đuôi tệp')
      const langInputs = screen.getAllByLabelText('Ngôn ngữ')
      await userEvent.type(extInputs[1], '.vue')
      await userEvent.type(langInputs[1], 'typescript')

      await userEvent.click(screen.getByRole('button', { name: 'Lưu cấu hình dự án' }))
      expect(writeGraphifyRc).toHaveBeenCalledWith('p1', {
        languages: { inc: 'php', vue: 'typescript' },
        viz_node_limit: 4000,
        query_budget: 2500,
        query_depth: 3,
        demote_docs: true
      })
      expect(await screen.findByText('Đã lưu cấu hình dự án.')).toBeInTheDocument()
    })

    it('.graphifyrc cho phép viz_node_limit=0 (không giới hạn) và kiểm tra chặt query_depth trong 1..6', async () => {
      const readGraphifyRc = vi.fn(async () => ({ languages: {} }))
      const writeGraphifyRc = vi.fn(async (_pid: string, cfg) => cfg)
      installNexgraph({ index: { readGraphifyRc, writeGraphifyRc } })
      render(<IndexOptionsDialog projectId="p1" onSubmit={() => {}} onClose={() => {}} />)

      await userEvent.click(screen.getByRole('button', { name: 'Chỉnh sửa cấu hình ngôn ngữ & truy vấn…' }))
      const vizInput = await screen.findByLabelText('Giới hạn nút hiển thị')
      const depthInput = screen.getByLabelText('Độ sâu truy vấn mặc định')
      expect(vizInput).toHaveAttribute('min', '0')
      expect(vizInput).toHaveAttribute('max', '1000000')
      expect(depthInput).toHaveAttribute('min', '1')
      expect(depthInput).toHaveAttribute('max', '6')

      await userEvent.type(vizInput, '0')
      await userEvent.type(depthInput, '7')
      await userEvent.click(screen.getByRole('button', { name: 'Lưu cấu hình dự án' }))
      expect(await screen.findByRole('alert')).toHaveTextContent('query_depth phải là số nguyên từ 1 đến 6.')
      expect(writeGraphifyRc).not.toHaveBeenCalled()

      await userEvent.clear(depthInput)
      await userEvent.type(depthInput, '6')
      await userEvent.click(screen.getByRole('button', { name: 'Lưu cấu hình dự án' }))
      expect(writeGraphifyRc).toHaveBeenCalledWith('p1', {
        languages: {},
        viz_node_limit: 0,
        query_budget: null,
        query_depth: 6,
        demote_docs: false
      })
    })
  })

  describe('G009 A05: Preflight preview & test_preflight_never_starts_job', () => {
    it('test_preflight_never_starts_job: đổi bộ lọc và hủy tạo 0 job và ghi 0 config; chỉ xác nhận mới tạo 1 snapshot/job', async () => {
      const scan = vi.fn(async () => ({
        files: 4,
        by_language: { python: 3, typescript: 1 },
        large: false,
        threshold: 5000,
        top_dirs: [{ path: 'src', files: 4 }],
        preflight: {
          total_files: 4,
          total_loc: 320,
          total_bytes: 12000,
          estimated_seconds: 0.4,
          estimated_ram_mb: 96,
          suggested_subdirs: [],
          language_breakdown: { python: { files: 3, loc: 240, bytes: 9000 } },
          heavy_files: [{ path: 'src/big.py', bytes: 200000, loc: 5000, language: 'python', reason: 'large_file' }],
          long_line_files: [{ path: 'src/min.ts', bytes: 4000, max_line_bytes: 900, avg_bytes_per_line: 900, language: 'typescript', reason: 'long_line' }],
          generated_dirs: [{ path: 'generated', files: 12, bytes: 30000, reason: 'generated_dir' }],
          exclusion_reasons: { generated: 12, sensitive: 1 },
          phase_estimates: {
            structural: { phase: 'structural', files: 4, loc: 320, estimated_seconds: 0.4, estimated_ram_mb: 96 },
            semantic: { phase: 'semantic', files: 4, loc: 320, estimated_seconds: 0.14, estimated_ram_mb: 180, estimated_chunks: 4 }
          },
          scope_snapshot: { digest: 'a'.repeat(64), effective_files: 4, policy_enforced: true }
        }
      }))
      const { api } = installNexgraph({ index: { scan } })
      const onSubmit = vi.fn()
      const onClose = vi.fn()
      const onConfirmSnapshot = vi.fn()

      const { unmount } = render(
        <IndexOptionsDialog projectId="p1" onSubmit={onSubmit} onConfirmSnapshot={onConfirmSnapshot} onClose={onClose} />
      )

      const preview = await screen.findByRole('region', { name: 'Xem trước phạm vi quét' })
      expect(preview).toHaveTextContent('4 tệp')
      expect(preview).toHaveTextContent('src/big.py')
      expect(preview).toHaveTextContent('src/min.ts')
      expect(preview).toHaveTextContent('generated')
      expect(preview).toHaveTextContent('Pha 1 cấu trúc')
      expect(preview).toHaveTextContent('Pha 2 ngữ nghĩa')

      await userEvent.type(screen.getByRole('textbox', { name: 'Mẫu bỏ qua' }), 'tmp/')
      await userEvent.type(screen.getByRole('textbox', { name: 'Mẫu chỉ gồm (include globs)' }), 'src/**')
      await waitFor(() => expect(scan.mock.calls.length).toBeGreaterThanOrEqual(2))

      // Huỷ hộp thoại: beforeConfirm = 0
      await userEvent.click(screen.getByRole('button', { name: 'Huỷ' }))
      expect(onClose).toHaveBeenCalledTimes(1)
      expect(onSubmit).not.toHaveBeenCalled()
      expect(onConfirmSnapshot).not.toHaveBeenCalled()
      expect(api.index.start).not.toHaveBeenCalled()
      expect(api.index.writeGraphifyRc).not.toHaveBeenCalled()
      unmount()

      // Mở lại và xác nhận: afterConfirm = 1
      render(
        <IndexOptionsDialog projectId="p1" onSubmit={onSubmit} onConfirmSnapshot={onConfirmSnapshot} onClose={onClose} />
      )
      await screen.findByRole('region', { name: 'Xem trước phạm vi quét' })
      await userEvent.click(screen.getByRole('button', { name: 'Index lại với tuỳ chọn này' }))
      expect(onSubmit).toHaveBeenCalledTimes(1)
      expect(onConfirmSnapshot).toHaveBeenCalledTimes(1)
      const snap = onConfirmSnapshot.mock.calls[0][0]
      expect(Object.isFrozen(snap)).toBe(true)
      expect(snap.preflightDigest).toBe('a'.repeat(64))
    })

    it('G009: hiển thị role=alert khi index.scan thất bại và truyền đủ includeGlobs + scopeSnapshot trong onSubmit', async () => {
      installNexgraph({
        index: { scan: vi.fn(async () => { throw new Error('Scan preflight error') }) }
      })
      const onSubmit = vi.fn()
      render(<IndexOptionsDialog projectId="p1" onSubmit={onSubmit} onClose={() => {}} />)

      expect(await screen.findByRole('alert')).toHaveTextContent('Scan preflight error')
      await userEvent.type(screen.getByRole('textbox', { name: 'Mẫu chỉ gồm (include globs)' }), 'src/**')
      await userEvent.click(screen.getByRole('button', { name: 'Index lại với tuỳ chọn này' }))
      expect(onSubmit).toHaveBeenCalledWith(expect.objectContaining({
        includeGlobs: ['src/**'],
        scopeSnapshot: expect.objectContaining({ includeGlobs: ['src/**'] })
      }))
    })
  })
})
