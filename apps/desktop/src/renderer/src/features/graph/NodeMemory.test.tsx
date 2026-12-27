// @vitest-environment jsdom
import type { AnchorAnnotation } from '@nexgraph/contracts/m3-analysis'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { installNexgraph } from '../../test-utils'
import { LineAnnotationGutter, selectContextAnnotations } from './LineAnnotationGutter'
import { NodeMemory } from './NodeMemory'

describe('NodeMemory', () => {
  it('hiện bài học và ghi nhớ của nút, thêm ghi nhớ tay rồi tải lại', async () => {
    const { api } = installNexgraph()
    vi.mocked(api.memory.recall).mockResolvedValue({
      node_id: 'a#file', node_exists: true, lesson: { status: 'tentative', node: 'a#file', n: 1, score: 1 },
      memories: [{ id: 1, kind: 'incident', text: 'Từng lỗi đăng nhập', node_ids: ['a#file', 'b#file'], missing_node_ids: ['b#file'],
        outcome: null, created_at: 0, source: 'mcp' }]
    })
    vi.mocked(api.memory.add).mockResolvedValueOnce({ id: 1, created: false })
    render(<NodeMemory projectId="p1" nodeId="a#file" />)
    expect(await screen.findByText('Mới được đánh giá hữu ích một lần')).toBeInTheDocument()
    expect(screen.getByText(/Từng lỗi đăng nhập/)).toHaveTextContent('1 nút không còn trong đồ thị')
    await userEvent.selectOptions(screen.getByLabelText('Loại ghi nhớ'), 'owner')
    await userEvent.type(screen.getByLabelText('Nội dung ghi nhớ'), 'Nhóm A')
    await userEvent.click(screen.getByRole('button', { name: 'Thêm ghi nhớ' }))
    expect(api.memory.add).toHaveBeenCalledWith('p1', 'owner', 'Nhóm A', ['a#file'])
    expect(await screen.findByRole('status')).toHaveTextContent('Đã có ghi nhớ này.')
    expect(api.memory.recall).toHaveBeenCalledTimes(2)
  })

  it('CH-11: tìm ghi nhớ toàn dự án bằng memory.recall({ q }) và xoá lọc', async () => {
    const recall = vi.fn(async (_pid: string, req: { node?: string; q?: string }) => {
      if (req.q) {
        return {
          memories: [{
            id: 2, kind: 'decision' as const, text: 'Dùng JWT thay cookie', node_ids: ['auth#file', 'login#file'],
            missing_node_ids: [], outcome: null, created_at: 0, source: 'nguoi_dung' as const
          }]
        }
      }
      return { node_id: 'a#file', node_exists: true, memories: [] }
    })
    installNexgraph({ memory: { recall } })
    render(<NodeMemory projectId="p1" nodeId="a#file" />)
    expect(await screen.findByText('Chưa có ghi nhớ nào cho nút này.')).toBeInTheDocument()

    await userEvent.type(screen.getByLabelText('Tìm ghi nhớ toàn dự án'), 'JWT')
    await userEvent.click(screen.getByRole('button', { name: 'Tìm' }))
    expect(recall).toHaveBeenLastCalledWith('p1', { q: 'JWT' })
    expect(await screen.findByText(/Dùng JWT thay cookie/)).toBeInTheDocument()
    expect(screen.getByText(/2 nút neo/)).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Xoá lọc' }))
    expect(recall).toHaveBeenLastCalledWith('p1', { node: 'a#file' })
  })

  it('CH-11: neo nhiều nút vào một ghi nhớ thông qua bộ chọn symbol', async () => {
    const search = vi.fn(async () => [{
      score: 1,
      node: {
        id: 'b#file', kind: 'function' as const, label: 'verifyToken', qualified_name: 'verifyToken',
        language: 'ts', file: 'src/auth.ts', line_start: 10, line_end: 20, is_test: false, origin: 'ast' as const,
        signature: null, community: null
      }
    }])
    const add = vi.fn(async () => ({ id: 9, created: true }))
    installNexgraph({ graph: { search }, memory: { add } })
    render(<NodeMemory projectId="p1" nodeId="a#file" />)

    await userEvent.click(screen.getByRole('button', { name: '+ Neo thêm nút' }))
    await userEvent.type(screen.getByLabelText('Tìm nút để neo thêm'), 'verify')
    await userEvent.click(await screen.findByRole('button', { name: /verifyToken/ }))
    expect(screen.getByRole('listitem')).toHaveTextContent('verifyToken')

    await userEvent.selectOptions(screen.getByLabelText('Loại ghi nhớ'), 'decision')
    await userEvent.type(screen.getByLabelText('Nội dung ghi nhớ'), 'Hai nút dùng chung phiên')
    await userEvent.click(screen.getByRole('button', { name: 'Thêm ghi nhớ' }))
    expect(add).toHaveBeenCalledWith('p1', 'decision', 'Hai nút dùng chung phiên', ['a#file', 'b#file'])
  })

  it('W2.1: bộ nhớ hai trục thời gian — badge Cần rà lại, Xác nhận vẫn đúng, Thay thế, Xoá mềm và tab Lịch sử', async () => {
    const staleMem = {
      id: 10, kind: 'decision' as const, text: 'Dùng Redis cache', node_ids: ['a#file'], missing_node_ids: [],
      outcome: null, created_at: 100, source: 'nguoi_dung' as const,
      valid_from_commit: 'abc1234567890', trang_thai: 'can_ra_lai' as const, needs_review: true
    }
    const expiredMem = {
      id: 5, kind: 'decision' as const, text: 'Bản cũ memcached', node_ids: ['a#file'], missing_node_ids: [],
      outcome: null, created_at: 50, source: 'nguoi_dung' as const,
      trang_thai: 'het_hieu_luc' as const, superseded_by: 10, needs_review: false
    }
    const recall = vi.fn(async (_pid: string, q: { includeHistory?: boolean }) => ({
      node_id: 'a#file', node_exists: true,
      memories: q.includeHistory ? [staleMem, expiredMem] : [staleMem]
    }))
    const update = vi.fn(async () => ({ ...staleMem, trang_thai: 'hieu_luc' as const, needs_review: false }))
    const remove = vi.fn(async () => ({ deleted: true, id: 10, trang_thai: 'het_hieu_luc' as const }))
    const add = vi.fn(async () => ({ id: 11, created: true }))
    installNexgraph({ memory: { recall, update, remove, add } })
    render(<NodeMemory projectId="p1" nodeId="a#file" />)

    expect(await screen.findByText('Cần rà lại (mã đã đổi)')).toBeInTheDocument()
    await userEvent.click(screen.getByRole('button', { name: 'Xác nhận vẫn đúng' }))
    expect(update).toHaveBeenCalledWith('p1', 10, { confirm: true, trang_thai: 'hieu_luc' })

    await userEvent.click(screen.getByRole('button', { name: 'Thay thế' }))
    expect(screen.getByText('Đang tạo bản mới thay thế ghi nhớ #10')).toBeInTheDocument()
    const textarea = screen.getByLabelText('Nội dung ghi nhớ')
    await userEvent.clear(textarea)
    await userEvent.type(textarea, 'Chuyển sang SQLite cache')
    await userEvent.click(screen.getByRole('button', { name: 'Lưu bản thay thế' }))
    expect(add).toHaveBeenCalledWith('p1', 'decision', 'Chuyển sang SQLite cache', ['a#file'], { supersedesId: 10 })

    await userEvent.click(screen.getByRole('button', { name: 'Xoá ghi nhớ #10' }))
    expect(remove).toHaveBeenCalledWith('p1', 10)

    await userEvent.click(screen.getByRole('tab', { name: 'Lịch sử' }))
    expect(recall).toHaveBeenLastCalledWith('p1', { node: 'a#file', includeHistory: true })
    expect(await screen.findByText('Hết hiệu lực')).toBeInTheDocument()
    expect(screen.getByText(/Thay bởi #10/)).toBeInTheDocument()
  })

  it('G030 H07: truy vấn hai trục as_of × known_at trong NodeMemory và giữ nhãn Chưa xác định cho bản cũ thiếu valid_at', async () => {
    const legacyMem = {
      id: 21,
      kind: 'decision' as const,
      text: 'Quyết định cũ trước v13',
      node_ids: ['a#file'],
      missing_node_ids: [],
      outcome: null,
      created_at: 1_700_000_000,
      valid_at: null,
      source: 'nguoi_dung' as const,
      trang_thai: 'hieu_luc' as const
    }
    const recall = vi.fn(async () => ({ node_id: 'a#file', node_exists: true, memories: [legacyMem] }))
    installNexgraph({ memory: { recall } })
    render(<NodeMemory projectId="p1" nodeId="a#file" />)

    expect(await screen.findByText('Hiệu lực: Chưa xác định')).toBeInTheDocument()

    await userEvent.click(screen.getByRole('button', { name: 'Mốc 2 trục' }))
    await userEvent.type(screen.getByLabelText('Hiệu lực tại (as_of)'), '2026-12-07')
    await userEvent.type(screen.getByLabelText('Thời điểm biết (known_at)'), '2026-12-08')
    await userEvent.click(screen.getByRole('button', { name: 'Áp dụng mốc' }))

    expect(recall).toHaveBeenLastCalledWith('p1', expect.objectContaining({
      node: 'a#file',
      as_of: expect.any(Number),
      known_at: expect.any(Number)
    }))
  })

  it('G030 H06: tab Ghi chú dòng gọi recall(scope="annotations") và hiển thị ghi chú riêng tư vs chia sẻ', async () => {
    const ann: AnchorAnnotation = {
      id: 'ann-1',
      project_id: 'p1',
      rel_path: 'src/auth.ts',
      line: 14,
      node_id: 'src/auth.ts#login',
      content_digest: 'a'.repeat(64),
      body: 'Ghi chú riêng kiểm tra token',
      shared: false,
      rebind_status: 'bound',
      author: 'user',
      created_at: 1_700_000_000,
      updated_at: 1_700_000_000
    }
    const recall = vi.fn(async (_pid: string, q: { scope?: string }) => {
      if (q.scope === 'annotations') {
        return { memories: [], annotations: [ann as unknown as Record<string, unknown>] }
      }
      return { node_id: 'src/auth.ts#login', node_exists: true, memories: [] }
    })
    installNexgraph({ memory: { recall } })
    render(<NodeMemory projectId="p1" nodeId="src/auth.ts#login" relPath="src/auth.ts" line={14} />)

    await userEvent.click(screen.getByRole('tab', { name: 'Ghi chú dòng' }))
    const bodyEl = await screen.findByText('Ghi chú riêng kiểm tra token')
    const annItem = bodyEl.closest('li')
    expect(annItem).not.toBeNull()
    if (annItem) {
      expect(within(annItem).getByText('Riêng tư (chỉ bạn xem)')).toBeInTheDocument()
      expect(within(annItem).getByText('Đã neo')).toBeInTheDocument()
    }
  })

  it('B27-07: nút repository/thư mục (relPath=".") không gọi annotationsList với "." và hiện thông báo gọn thay vì lỗi đỏ', async () => {
    const annotationsList = vi.fn(async () => [])
    installNexgraph({
      memory: {
        recall: vi.fn(async () => ({ memories: [] })),
        annotationsList
      } as never
    })
    render(<NodeMemory projectId="p1" nodeId="repo#repository" nodeKind="repository" relPath="." line={1} />)

    await userEvent.click(screen.getByRole('tab', { name: 'Ghi chú dòng' }))
    expect(
      screen.getByText(/Ghi chú dòng chỉ áp dụng cho nút gắn với tệp mã nguồn/)
    ).toBeInTheDocument()
    expect(screen.queryByRole('alert')).toBeNull()
    expect(annotationsList).not.toHaveBeenCalled()
  })
})

describe('LineAnnotationGutter (H06)', () => {
  it('mặc định Riêng tư (shared: false), không rò sang @ context và cho phép sửa/xoá', async () => {
    const onCreate = vi.fn(async (_pid: string, input) => ({
      id: 'ann-new',
      project_id: 'p1',
      rel_path: input.rel_path,
      line: input.line,
      node_id: input.node_id ?? null,
      content_digest: 'b'.repeat(64),
      body: input.body,
      shared: input.shared,
      rebind_status: 'bound' as const,
      author: input.author,
      created_at: 1_700_000_100,
      updated_at: 1_700_000_100
    }))
    const onUpdate = vi.fn(async (_pid: string, id: string, patch) => ({
      id,
      project_id: 'p1',
      rel_path: 'src/app.ts',
      line: 10,
      node_id: null,
      content_digest: 'b'.repeat(64),
      body: patch.body ?? 'Nội dung đã sửa',
      shared: patch.shared ?? false,
      rebind_status: 'bound' as const,
      author: 'user' as const,
      created_at: 1_700_000_100,
      updated_at: 1_700_000_200
    }))
    const onDelete = vi.fn(async () => {})
    const onAttach = vi.fn()

    render(
      <LineAnnotationGutter
        projectId="p1"
        relPath="src/app.ts"
        line={10}
        onLoadAnnotations={async () => []}
        onCreateAnnotation={onCreate}
        onUpdateAnnotation={onUpdate}
        onDeleteAnnotation={onDelete}
        onAttachContextAnnotations={onAttach}
      />
    )

    const shareToggle = screen.getByRole('checkbox', { name: /Chia sẻ ghi chú này với Nex/ })
    expect(shareToggle).not.toBeChecked()
    const shareLabel = shareToggle.closest('label')
    expect(shareLabel).toHaveStyle({ display: 'inline-flex', width: 'auto', whiteSpace: 'normal' })
    const filterGroup = screen.getByRole('group', { name: 'Lọc ghi chú theo quyền và trạng thái neo' })
    expect(filterGroup).toHaveStyle({ display: 'flex', flexWrap: 'wrap', gap: '6px' })
    for (const btn of within(filterGroup).getAllByRole('button')) {
      expect(btn).toHaveStyle({ width: 'auto', whiteSpace: 'nowrap' })
    }

    await userEvent.type(screen.getByLabelText('Nội dung ghi chú dòng'), 'Lưu ý private tại dòng 10')
    await userEvent.click(screen.getByRole('button', { name: 'Lưu ghi chú dòng' }))
    expect(onCreate).toHaveBeenCalledWith('p1', expect.objectContaining({
      rel_path: 'src/app.ts',
      line: 10,
      body: 'Lưu ý private tại dòng 10',
      shared: false,
      author: 'user'
    }))

    expect(await screen.findByText('Lưu ý private tại dòng 10')).toBeInTheDocument()
    // Chỉ ghi chú Chia sẻ mới đi qua @ context; nút gắn @ bị disabled khi tất cả đều Riêng tư
    expect(screen.getByRole('button', { name: /Gắn vào @ \(0\)/ })).toBeDisabled()
    expect(selectContextAnnotations([
      {
        id: 'priv', project_id: 'p1', rel_path: 'a.ts', line: 1, node_id: null, content_digest: 'a'.repeat(64),
        body: 'secret', shared: false, rebind_status: 'bound', author: 'user', created_at: 1, updated_at: 1
      },
      {
        id: 'pub', project_id: 'p1', rel_path: 'a.ts', line: 2, node_id: null, content_digest: 'b'.repeat(64),
        body: 'public', shared: true, rebind_status: 'bound', author: 'user', created_at: 1, updated_at: 1
      }
    ]).map((a) => a.id)).toEqual(['pub'])

    await userEvent.click(screen.getByRole('button', { name: 'Sửa' }))
    const editBox = screen.getByLabelText('Sửa nội dung ghi chú #ann-new')
    // Sửa ghi chú không tự chuyển sang Chia sẻ
    expect(screen.getByRole('checkbox', { name: 'Chia sẻ ghi chú #ann-new' })).not.toBeChecked()
    await userEvent.clear(editBox)
    await userEvent.type(editBox, 'Nội dung đã sửa giữ riêng tư')
    await userEvent.click(screen.getByRole('button', { name: 'Lưu thay đổi' }))
    expect(onUpdate).toHaveBeenCalledWith('p1', 'ann-new', { body: 'Nội dung đã sửa giữ riêng tư', shared: false })

    await userEvent.click(screen.getByRole('button', { name: 'Xoá' }))
    expect(onDelete).toHaveBeenCalledWith('p1', 'ann-new')
  })

  it('hiển thị trạng thái gắn lại neo ambiguous / unbound và yêu cầu người dùng tự chọn ứng viên', async () => {
    const onRebind = vi.fn(async (_pid: string, input) => ({
      id: input.annotationId,
      project_id: 'p1',
      rel_path: 'src/app.ts',
      line: input.targetLine,
      node_id: input.targetNodeId ?? null,
      content_digest: 'c'.repeat(64),
      body: 'Ghi chú bị dịch dòng',
      shared: false,
      rebind_status: 'bound' as const,
      author: 'user' as const,
      created_at: 1,
      updated_at: 2
    }))

    const annotations: AnchorAnnotation[] = [
      {
        id: 'ann-amb',
        project_id: 'p1',
        rel_path: 'src/app.ts',
        line: 5,
        node_id: null,
        content_digest: 'c'.repeat(64),
        body: 'Ghi chú bị dịch dòng',
        shared: false,
        rebind_status: 'ambiguous',
        author: 'user',
        created_at: 1,
        updated_at: 1,
        candidates: [
          { line: 22, node_id: 'src/app.ts#fnA', preview: 'const ok = verify()' },
          { line: 48, node_id: 'src/app.ts#fnB', preview: 'const ok = verify()' }
        ]
      },
      {
        id: 'ann-unb',
        project_id: 'p1',
        rel_path: 'src/app.ts',
        line: 9,
        node_id: null,
        content_digest: 'd'.repeat(64),
        body: 'Ghi chú mất đích',
        shared: false,
        rebind_status: 'unbound',
        author: 'user',
        created_at: 1,
        updated_at: 1
      }
    ]

    render(
      <LineAnnotationGutter
        projectId="p1"
        relPath="src/app.ts"
        line={30}
        onLoadAnnotations={async () => annotations}
        onRebindAnnotation={onRebind}
      />
    )

    expect(await screen.findByText('Nhiều ứng viên')).toBeInTheDocument()
    expect(screen.getByText('Chưa gắn')).toBeInTheDocument()

    const ambRegion = screen.getByRole('region', { name: 'Ứng viên gắn lại neo' })
    const pickButtons = within(ambRegion).getAllByRole('button', { name: 'Chọn neo này' })
    expect(pickButtons).toHaveLength(2)
    await userEvent.click(pickButtons[1])
    expect(onRebind).toHaveBeenCalledWith('p1', {
      annotationId: 'ann-amb',
      targetLine: 48,
      targetNodeId: 'src/app.ts#fnB'
    })
  })
})
