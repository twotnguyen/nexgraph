// @vitest-environment jsdom
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'
import { setLocale } from '../../shared/lib/locale'
import { installNexgraph } from '../../test-utils'
import { mergeExcerpts, type MultiBufferRequest } from '../editor/multiBuffer'
import { MultiBufferView } from './MultiBufferView'

const tabProps = vi.hoisted(() => vi.fn())
vi.mock('../editor/EditorTab', () => ({
  EditorTab: (props: { projectId: string; file: string; line: number; lineEnd: number; locked?: boolean; suppressStatusBar?: boolean; onDirtyChange: (file: string, dirty: boolean) => void }) => {
    tabProps(props)
    return <textarea aria-label={`editor:${props.file}`} />
  }
}))

const request: MultiBufferRequest = {
  id: 'multi-1', title: 'Tham chiếu', excerpts: [
    { id: 'a', file: 'src/a.ts', startLine: 3, endLine: 5 },
    { id: 'b', file: 'src/b.ts', startLine: 9, endLine: 11, label: 'B' }
  ]
}

describe('MultiBufferView', () => {
  it('renders a sticky file:line header and opens the original file at that line', () => {
    const onOpenFile = vi.fn()
    render(<MultiBufferView projectId="p1" request={request} onOpenFile={onOpenFile} />)
    const header = screen.getByRole('button', { name: 'src/a.ts:3' })
    expect(header.textContent).toContain('src/a.ts:3')
    expect(header.style.position).toBe('sticky')
    expect(header.style.top).toBe('0px')
    fireEvent.click(header)
    expect(onOpenFile).toHaveBeenCalledWith('src/a.ts', 3)
  })

  it('uses a translated line-range label when the excerpt has no label', () => {
    setLocale('vi')
    render(<MultiBufferView projectId="p1" request={request} />)
    expect(screen.getByRole('button', { name: 'src/a.ts:3' }).textContent).toContain('dòng 3–5')
  })

  it('marks excerpt boundaries and keeps editing bound to the original model', () => {
    const onDirtyChange = vi.fn()
    render(<MultiBufferView projectId="p1" request={request} onDirtyChange={onDirtyChange} />)
    const sections = document.querySelectorAll('.multi-buffer-excerpt')
    expect(sections).toHaveLength(2)
    expect(sections[0].getAttribute('aria-label')).toBe('src/a.ts:3-5')
    const firstSection = sections[0] as HTMLElement
    expect(firstSection.style.borderBottom).toContain('1px solid')
    expect(tabProps).toHaveBeenCalledWith(expect.objectContaining({ file: 'src/a.ts', line: 3, lineEnd: 5, projectId: 'p1' }))
    expect(tabProps).toHaveBeenCalledWith(expect.objectContaining({ file: 'src/b.ts', line: 9, lineEnd: 11 }))
    const firstCall = tabProps.mock.calls[0][0]
    expect(firstCall.onDirtyChange).toBe(onDirtyChange)
  })

  it('truyền trạng thái khoá theo từng tệp và cập nhật khi toggle sau khi mở', () => {
    tabProps.mockClear()
    const view = render(<MultiBufferView projectId="p1" request={request} lockedFiles={new Set(['src/a.ts'])} />)
    expect(tabProps).toHaveBeenCalledWith(expect.objectContaining({ file: 'src/a.ts', locked: true }))
    expect(tabProps).toHaveBeenCalledWith(expect.objectContaining({ file: 'src/b.ts', locked: false }))
    view.rerender(<MultiBufferView projectId="p1" request={request} lockedFiles={new Set(['src/b.ts'])} />)
    expect(tabProps).toHaveBeenLastCalledWith(expect.objectContaining({ file: 'src/b.ts', locked: true }))
    expect(tabProps).toHaveBeenCalledWith(expect.objectContaining({ file: 'src/a.ts', locked: false }))
  })

  it('chỉ một EditorTab có tiêu điểm đóng góp lên StatusBar toàn cục, không nhân bản mục trạng thái', () => {
    tabProps.mockClear()
    render(<MultiBufferView projectId="p1" request={request} />)
    expect(tabProps).toHaveBeenCalledWith(expect.objectContaining({ file: 'src/a.ts', suppressStatusBar: false }))
    expect(tabProps).toHaveBeenCalledWith(expect.objectContaining({ file: 'src/b.ts', suppressStatusBar: true }))

    tabProps.mockClear()
    fireEvent.focus(screen.getByLabelText('editor:src/b.ts'))
    expect(tabProps).toHaveBeenCalledWith(expect.objectContaining({ file: 'src/a.ts', suppressStatusBar: true }))
    expect(tabProps).toHaveBeenCalledWith(expect.objectContaining({ file: 'src/b.ts', suppressStatusBar: false }))
  })

  it('does nothing on header click when no opener was provided', () => {
    render(<MultiBufferView projectId="p1" request={request} />)
    expect(() => fireEvent.click(screen.getByRole('button', { name: 'src/b.ts:9' }))).not.toThrow()
  })

  it('C10: gộp A:4-8 và A:7-11 thành A:4-11 bảo toàn 3 neo gốc, bấm neo A:7-11 nhảy đúng dòng 7', () => {
    setLocale('vi')
    const merged = mergeExcerpts([
      { id: 'anc-1', file: 'A.ts', startLine: 4, endLine: 8, revision: 'rev-a', label: 'A:4-8' },
      { id: 'anc-2', file: 'A.ts', startLine: 7, endLine: 11, revision: 'rev-a', label: 'A:7-11' },
      { id: 'anc-3', file: 'B.ts', startLine: 4, endLine: 8, revision: 'rev-b', label: 'B:4-8' }
    ])
    expect(merged.map((e) => e.id)).toEqual(['A.ts:4-11', 'B.ts:4-8'])
    expect(merged.reduce((acc, e) => acc + (e.anchors?.length ?? 0), 0)).toBe(3)

    const onOpenFile = vi.fn()
    render(
      <MultiBufferView
        projectId="p1"
        request={{ id: 'g012', title: 'G012', excerpts: merged }}
        onOpenFile={onOpenFile}
      />
    )
    fireEvent.click(screen.getByRole('button', { name: 'Mở neo A:7-11' }))
    expect(onOpenFile).toHaveBeenCalledWith('A.ts', 7)
  })

  it('C10: ảo hoá Monaco ngoài khung nhìn, cảnh báo stale theo revision, bỏ B khỏi xem trước Nex và huỷ fetch khi đổi tệp', () => {
    setLocale('vi')
    tabProps.mockClear()
    const manyExcerpts = Array.from({ length: 6 }, (_, i) => ({
      id: `f${i}.ts:1-5`,
      file: `f${i}.ts`,
      startLine: 1,
      endLine: 5,
      revision: i === 0 ? 'rev-old' : 'rev-ok'
    }))
    const onShareToNex = vi.fn()
    let capturedSignal: AbortSignal | undefined
    const fetchExcerptPage = vi.fn((_offset: number, signal: AbortSignal) => {
      capturedSignal = signal
      return new Promise<never>(() => {})
    })

    const view = render(
      <MultiBufferView
        projectId="p1"
        request={{ id: 'virt-1', title: 'Ảo hoá', excerpts: manyExcerpts }}
        maxMountedEditors={2}
        currentRevisions={{ 'f0.ts': 'rev-new', 'f1.ts': 'rev-ok' }}
        onShareToNex={onShareToNex}
        fetchExcerptPage={fetchExcerptPage}
      />
    )

    // Chỉ 2 EditorTab đầu được gắn; 4 đoạn còn lại là placeholder ảo hoá
    expect(document.querySelectorAll('[data-virtualized="true"]')).toHaveLength(4)
    expect(screen.getByText('Lệch phiên bản')).toBeInTheDocument()

    // Bật xem trước gửi Nex, bỏ f1.ts và gửi phần còn lại
    fireEvent.click(screen.getByRole('button', { name: 'Xem trước gửi Nex' }))
    fireEvent.click(screen.getByLabelText('Chọn đoạn f1.ts:1-5 gửi Nex'))
    fireEvent.click(screen.getByRole('button', { name: 'Gửi cho Nex' }))
    expect(onShareToNex).toHaveBeenCalledTimes(1)
    const sentFiles = onShareToNex.mock.calls[0][0].map((item: { file: string }) => item.file)
    expect(sentFiles).toContain('f0.ts')
    expect(sentFiles).not.toContain('f1.ts')

    // Bắt đầu tải trang tiếp rồi đổi tệp/request -> signal bị abort ngay
    fireEvent.click(screen.getByRole('button', { name: 'Tải trang tiếp' }))
    expect(capturedSignal?.aborted).toBe(false)
    view.rerender(
      <MultiBufferView
        projectId="p1"
        request={{ id: 'virt-2', title: 'Khác', excerpts: [{ id: 'other.ts:1-3', file: 'other.ts', startLine: 1, endLine: 3 }] }}
        fetchExcerptPage={fetchExcerptPage}
      />
    )
    expect(capturedSignal?.aborted).toBe(true)
  })

  it('G012: hiển thị role=alert khi fetchExcerptPage hoặc fs.read lỗi thật, nhưng bỏ qua AbortError', async () => {
    setLocale('vi')
    const abortErr = Object.assign(new Error('Aborted'), { name: 'AbortError' })
    const fetchExcerptPage = vi.fn()
      .mockRejectedValueOnce(abortErr)
      .mockRejectedValueOnce(new Error('Fetch excerpts failed'))
    const { emit } = installNexgraph({
      fs: { read: vi.fn(async () => { throw new Error('Disk read failed') }) }
    })

    render(
      <MultiBufferView
        projectId="p1"
        request={request}
        fetchExcerptPage={fetchExcerptPage}
      />
    )

    // AbortError bị bỏ qua, không hiện alert
    fireEvent.click(screen.getByRole('button', { name: 'Tải trang tiếp' }))
    await waitFor(() => expect(fetchExcerptPage).toHaveBeenCalledTimes(1))
    expect(screen.queryByRole('alert')).toBeNull()

    // Lỗi thật từ fetchExcerptPage hiện role=alert
    fireEvent.click(screen.getByRole('button', { name: 'Tải trang tiếp' }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Fetch excerpts failed')

    // Lỗi từ fs.read khi changes_updated cũng hiện role=alert
    emit({ type: 'changes_updated', project_id: 'p1' })
    expect(await screen.findByRole('alert')).toHaveTextContent('Disk read failed')
  })
})
