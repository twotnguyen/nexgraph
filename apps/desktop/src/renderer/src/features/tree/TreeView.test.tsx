// @vitest-environment jsdom
import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import type { ReactNode } from 'react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { GraphNode, Neighborhood, NodeKind } from '@nexgraph/contracts/graph-types'
import type { LspDiagnosticsEvent, ProjectDirectory } from '@nexgraph/contracts/api'
import { emptyChanges, installNexgraph } from '../../test-utils'
import { startDiagnostics } from '../editor/diagnostics'
import { setLocale, useLocale } from '../../shared/lib/locale'
import { setPlatformOverrideForTest } from '../../shared/lib/commands'
import { getActiveLocalShortcuts } from '../../shared/lib/viewShortcuts'
import { TreeView } from './TreeView'

const gnode = (id: string, kind: NodeKind, label: string, line: number | null = null): GraphNode => ({ id, kind, label, qualified_name: label,
  language: null, file: kind === 'directory' ? null : 'src/app.py', line_start: line, line_end: line, is_test: false, origin: 'ast', signature: null, community: null })

const hood = (center: GraphNode, kids: GraphNode[], truncated = false): Neighborhood => ({
  nodes: [center, ...kids],
  edges: kids.map((k, i) => ({ id: i + 1, source: center.id, target: k.id, type: 'CONTAINS', subtype: null, confidence: 'EXTRACTED' as const,
    confidence_score: 1, origin: 'ast', evidence: null })),
  truncated
})

const root = gnode('.#repository', 'repository', 'demo')
const src = gnode('src#directory', 'directory', 'src')
const readme = gnode('README.md#file', 'file', 'README.md')
const app = gnode('src/app.py#file', 'file', 'app.py')
const fnB = gnode('src/app.py::b#function', 'function', 'b', 20)
const fnA = gnode('src/app.py::a#function', 'function', 'a', 5)

const neighbors = vi.fn(async (_p: string, q: { node: string }) => {
  if (q.node === root.id) return hood(root, [readme, src])
  if (q.node === src.id) return hood(src, [app], true)
  if (q.node === app.id) return hood(app, [fnB, fnA])
  return hood(gnode(q.node, 'file', q.node), [])
})

afterEach(() => { setLocale('vi'); setPlatformOverrideForTest(null) })

/** Cha theo dõi locale như App thật: đổi ngôn ngữ thì cây vẽ lại. */
function LocaleHost({ render }: { render: () => ReactNode }) {
  useLocale()
  return <>{render()}</>
}

describe('TreeView', () => {
  it('cây mở thư mục khi bấm và gọi neighbors đúng tham số', async () => {
    const { api } = installNexgraph({ graph: { neighbors } })
    render(<TreeView projectId="p1" onOpenNode={() => {}} onOpenCode={() => {}} />)
    expect(api.graph.neighbors).toHaveBeenCalledWith('p1', { node: '.#repository', types: ['CONTAINS', 'DEFINES'], direction: 'out', depth: 1, limit: 500 })
    const items = await screen.findAllByRole('treeitem')
    expect(items.map((i) => i.getAttribute('aria-label'))).toEqual(['src', 'README.md']) // thư mục trước
    await userEvent.click(screen.getByRole('button', { name: 'Mở src' }))
    expect(await screen.findByRole('treeitem', { name: 'app.py' })).toBeInTheDocument()
    expect(screen.getAllByText('Tệp').length).toBeGreaterThan(0)
    expect(screen.getByText(/còn nữa, dùng Tìm kiếm/)).toBeInTheDocument()
  })

  it('symbol sắp theo dòng, mở code và mở node', async () => {
    installNexgraph({ graph: { neighbors } })
    const onOpenCode = vi.fn()
    const onOpenNode = vi.fn()
    render(<TreeView projectId="p1" onOpenNode={onOpenNode} onOpenCode={onOpenCode} />)
    await userEvent.click(await screen.findByRole('button', { name: 'Mở src' }))
    await userEvent.click(await screen.findByRole('button', { name: 'Mở rộng ký hiệu trong app.py' }))
    await screen.findByRole('treeitem', { name: 'a' })
    const labels = screen.getAllByRole('treeitem').map((i) => i.getAttribute('aria-label'))
    expect(labels.indexOf('a')).toBeLessThan(labels.indexOf('b'))
    await userEvent.click(screen.getByRole('button', { name: 'Mở mã a' }))
    expect(onOpenCode).toHaveBeenCalledWith('src/app.py', 5)
    await userEvent.click(screen.getByText('b'))
    expect(onOpenNode).toHaveBeenCalledWith('src/app.py::b#function')
  })

  it('điều hướng bằng phím mũi tên', async () => {
    installNexgraph({ graph: { neighbors } })
    render(<TreeView projectId="p1" onOpenNode={() => {}} onOpenCode={() => {}} />)
    const first = await screen.findByRole('treeitem', { name: 'src' })
    first.focus()
    fireEvent.keyDown(first, { key: 'ArrowRight' })
    await screen.findByRole('treeitem', { name: 'app.py' })
    fireEvent.keyDown(first, { key: 'ArrowDown' })
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('treeitem', { name: 'app.py' })))
    fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowLeft' })
    await waitFor(() => expect(document.activeElement).toBe(first))
    fireEvent.keyDown(first, { key: 'ArrowLeft' })
    await waitFor(() => expect(screen.queryByRole('treeitem', { name: 'app.py' })).toBeNull())
  })

  it('mở tệp cấu hình ngoài chỉ mục và giữ nhánh đã mở khi cây làm mới', async () => {
    let entries: ProjectDirectory['entries'] = [{ path: 'src/app.py', name: 'app.py', kind: 'file' }]
    const list = vi.fn(async (_pid: string, path: string): Promise<ProjectDirectory> => ({
      entries: path === '.' ? [
        { path: 'src', name: 'src', kind: 'directory' },
        { path: 'package.json', name: 'package.json', kind: 'file' }
      ] : entries,
      truncated: false
    }))
    const index = vi.fn(neighbors)
    installNexgraph({ fs: { list }, graph: { neighbors: index } })
    const onOpenCode = vi.fn()
    const explorer = (revision: number) => (
      <TreeView projectId="p1" compact revision={revision} onOpenNode={() => {}} onOpenCode={onOpenCode} activeFile="package.json" />
    )
    const tree = render(explorer(0))

    await userEvent.click(await screen.findByRole('treeitem', { name: 'package.json', selected: true }))
    expect(onOpenCode).toHaveBeenCalledWith('package.json', 1)
    await userEvent.click(screen.getByRole('treeitem', { name: 'src' }))
    expect(await screen.findByRole('treeitem', { name: 'app.py' })).toBeVisible()
    expect(index).not.toHaveBeenCalled()

    await userEvent.click(screen.getByRole('button', { name: 'Mở rộng ký hiệu trong app.py' }))
    expect(await screen.findByRole('treeitem', { name: 'a' })).toBeVisible()
    entries = [{ path: 'src/nest-cli.json', name: 'nest-cli.json', kind: 'file' }, ...entries]
    tree.rerender(explorer(1))

    expect(await screen.findByRole('treeitem', { name: 'nest-cli.json' })).toBeVisible()
    expect(screen.getByRole('treeitem', { name: 'src', expanded: true })).toBeVisible()
    expect(screen.getByRole('treeitem', { name: 'app.py', expanded: true })).toBeVisible()
  })
  it('tạo, đổi tên, nhân bản và chuyển tệp vào thùng rác từ cây', async () => {
    let entries: ProjectDirectory['entries'] = [{ path: 'old.txt', name: 'old.txt', kind: 'file' }]
    const list = vi.fn(async (): Promise<ProjectDirectory> => ({ entries, truncated: false }))
    const createFile = vi.fn(async (_pid: string, path: string) => {
      entries = [...entries, { path, name: path, kind: 'file' }]
    })
    const rename = vi.fn(async (_pid: string, from: string, to: string) => {
      entries = entries.map((entry) => entry.path === from ? { ...entry, path: to, name: to } : entry)
    })
    const copy = vi.fn(async () => {
      entries = [...entries, { path: 'new copy.txt', name: 'new copy.txt', kind: 'file' }]
      return 'new copy.txt'
    })
    const trash = vi.fn(async (_pid: string, path: string) => { entries = entries.filter((entry) => entry.path !== path) })
    installNexgraph({ fs: { list, createFile, rename, copy, trash } })
    const onOpenCode = vi.fn()
    const onRename = vi.fn()
    const onTrash = vi.fn()
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<TreeView projectId="p1" compact onOpenNode={() => {}} onOpenCode={onOpenCode} onRename={onRename} onTrash={onTrash} />)

    const old = await screen.findByRole('treeitem', { name: 'old.txt' })
    fireEvent.contextMenu(old, { clientX: 20, clientY: 20 })
    fireEvent.click(screen.getByRole('menuitem', { name: 'Đổi tên' }))
    const edit = screen.getByRole('textbox', { name: 'Đổi tên' })
    fireEvent.change(edit, { target: { value: 'new.txt' } })
    fireEvent.keyDown(edit, { key: 'Enter' })
    await screen.findByRole('treeitem', { name: 'new.txt' })
    expect(rename).toHaveBeenCalledWith('p1', 'old.txt', 'new.txt')
    expect(onRename).toHaveBeenCalledWith('old.txt', 'new.txt')

    fireEvent.contextMenu(screen.getByRole('treeitem', { name: 'new.txt' }), { clientX: 20, clientY: 20 })
    fireEvent.click(screen.getByRole('menuitem', { name: 'Nhân bản' }))
    await screen.findByRole('treeitem', { name: 'new copy.txt' })
    expect(copy).toHaveBeenCalledWith('p1', 'new.txt', '.')

    fireEvent.contextMenu(screen.getByRole('tree', { name: 'Cây dự án' }), { clientX: 20, clientY: 20 })
    fireEvent.click(screen.getByRole('menuitem', { name: 'Tệp mới' }))
    const input = screen.getByRole('textbox', { name: 'Tệp mới' })
    fireEvent.change(input, { target: { value: 'created.txt' } })
    fireEvent.keyDown(input, { key: 'Enter' })
    await screen.findByRole('treeitem', { name: 'created.txt' })
    expect(onOpenCode).toHaveBeenCalledWith('created.txt')

    const created = screen.getByRole('treeitem', { name: 'created.txt' })
    created.focus()
    fireEvent.keyDown(created, { key: 'Delete' })
    await waitFor(() => expect(trash).toHaveBeenCalledWith('p1', 'created.txt'))
    expect(onTrash).toHaveBeenCalledWith('created.txt')
    confirm.mockRestore()
  })

  it('không đổi tên hoặc xoá tệp chứa bản nháp chưa lưu', async () => {
    const list = vi.fn(async (): Promise<ProjectDirectory> => ({
      entries: [{ path: 'a.txt', name: 'a.txt', kind: 'file' }], truncated: false
    }))
    const rename = vi.fn()
    const trash = vi.fn()
    installNexgraph({ fs: { list, createFile: vi.fn(), rename, trash } })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)
    render(<TreeView projectId="p1" compact onOpenNode={() => {}} onOpenCode={() => {}} dirtyFiles={new Set(['a.txt'])} />)
    const item = await screen.findByRole('treeitem', { name: 'a.txt' })
    item.focus()
    fireEvent.keyDown(item, { key: 'F2' })
    expect(screen.getByRole('alert')).toHaveTextContent('Hãy lưu')
    fireEvent.keyDown(item, { key: 'Delete' })
    expect(screen.getByRole('alert')).toHaveTextContent('Hãy lưu')
    expect(rename).not.toHaveBeenCalled()
    expect(trash).not.toHaveBeenCalled()
    expect(confirm).not.toHaveBeenCalled()
    confirm.mockRestore()
  })

  it('lỗi thao tác đổi ngôn ngữ ngay khi cây còn mở', async () => {
    const list = vi.fn(async (): Promise<ProjectDirectory> => ({
      entries: [{ path: 'a.txt', name: 'a.txt', kind: 'file' }], truncated: false
    }))
    installNexgraph({ fs: { list, createFile: vi.fn(), rename: vi.fn(), trash: vi.fn() } })
    render(<LocaleHost render={() => <TreeView projectId="p1" compact onOpenNode={() => {}} onOpenCode={() => {}} dirtyFiles={new Set(['a.txt'])} />} />)
    const item = await screen.findByRole('treeitem', { name: 'a.txt' })
    item.focus()
    fireEvent.keyDown(item, { key: 'F2' })
    expect(screen.getByRole('alert')).toHaveTextContent('Hãy lưu các tệp đang sửa trước khi đổi tên hoặc di chuyển.')
    act(() => setLocale('en'))
    expect(screen.getByRole('alert')).toHaveTextContent('Save modified files before renaming or moving them.')
  })

  it('ghép đôi khi double-click và đóng khi middle-click trong cây compact', async () => {
    const list = vi.fn(async (): Promise<ProjectDirectory> => ({ entries: [{ path: 'app.py', name: 'app.py', kind: 'file' }], truncated: false }))
    installNexgraph({ fs: { list } })
    const onPreviewFile = vi.fn()
    const onPinFile = vi.fn()
    const onCloseFile = vi.fn()
    render(<TreeView projectId="p1" compact onOpenNode={() => {}} onOpenCode={() => {}}
      onPreviewFile={onPreviewFile} onPinFile={onPinFile} onCloseFile={onCloseFile} />)
    const row = await screen.findByRole('treeitem', { name: 'app.py' })

    fireEvent.click(row)
    expect(onPreviewFile).toHaveBeenCalledWith('app.py', 1)
    fireEvent.doubleClick(row)
    expect(onPinFile).toHaveBeenCalledWith('app.py', 1)
    fireEvent(row, new MouseEvent('auxclick', { bubbles: true, button: 1 }))
    expect(onCloseFile).toHaveBeenCalledWith('app.py')
  })

  it('tự mở rộng thư mục chứa tệp đang hoạt động', async () => {
    const list = vi.fn(async (_pid: string, path: string): Promise<ProjectDirectory> => ({
      entries: path === '.' ? [{ path: 'src', name: 'src', kind: 'directory' }]
        : [{ path: 'src/nest-cli.json', name: 'nest-cli.json', kind: 'file' }],
      truncated: false
    }))
    installNexgraph({ fs: { list } })
    render(<TreeView projectId="p1" compact onOpenNode={() => {}} onOpenCode={() => {}} activeFile="src/nest-cli.json" />)

    expect(await screen.findByRole('treeitem', { name: 'nest-cli.json', selected: true })).toBeVisible()
    expect(screen.getByRole('treeitem', { name: 'src', expanded: true })).toBeVisible()
  })

  it('hiện huy hiệu thay đổi git và số vấn đề trên dòng tệp', async () => {
    const list = vi.fn(async (): Promise<ProjectDirectory> => ({ entries: [{ path: 'app.py', name: 'app.py', kind: 'file' }], truncated: false }))
    installNexgraph({ fs: { list }, graph: {
      changes: vi.fn(async () => emptyChanges({ changed_files: [{ path: 'app.py', status: 'M', old_path: null }] }))
    } })
    let emit: (event: LspDiagnosticsEvent) => void = () => {}
    Object.assign(window.nexgraph, { lsp: {
      onDiagnostics: (cb: (event: LspDiagnosticsEvent) => void) => { emit = cb; return () => {} }
    } })
    const stop = startDiagnostics()
    const at = { start: { line: 1, character: 0 }, end: { line: 1, character: 0 } }
    act(() => emit({ projectId: 'p-badge', file: 'app.py', diagnostics: [
      { range: at, severity: 1, message: 'lỗi' }, { range: at, severity: 2, message: 'cảnh báo' }
    ] }))
    render(<TreeView projectId="p-badge" compact onOpenNode={() => {}} onOpenCode={() => {}} />)

    const row = await screen.findByRole('treeitem', { name: 'app.py' })
    expect(within(row).getByLabelText('Thay đổi git: M')).toHaveTextContent('M')
    expect(within(row).getByLabelText('2 vấn đề')).toHaveTextContent('2')
    stop()
  })

  it('G004 A03: tách biệt lỗi phân tích/loại trừ khỏi unresolved_refs và cho phép kiểm tra lỗi theo tệp', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const list = vi.fn(async (): Promise<ProjectDirectory> => ({
      entries: [
        { path: 'partial.py', name: 'partial.py', kind: 'file' },
        { path: 'ok.py', name: 'ok.py', kind: 'file' }
      ],
      truncated: false
    }))
    installNexgraph({
      fs: { list },
      graph: {
        stats: vi.fn(async () => ({
          files: 2,
          nodes_by_kind: { file: 2 },
          edges_by_type: {},
          languages: { python: 2 },
          unresolved: 9,
          unresolved_ref_count: 9,
          coverage: {
            candidates: 3,
            included: 1,
            partial: 1,
            excluded: 1,
            unindexed: 0,
            skipped: 0,
            failed: 0,
            coverage_pct: 66.7,
            unresolved_refs: 9
          },
          parse_errors: [
            {
              file: 'partial.py',
              language: 'python',
              phase: 'extract',
              line: 14,
              kind: 'parse_partial',
              message: 'IndentationError at line 14',
              remediation: 'Kiểm tra thụt lề tại dòng 14'
            }
          ]
        }))
      }
    })

    render(<TreeView projectId="p-cov" compact onOpenNode={() => {}} onOpenCode={onOpenCode} />)

    const covBar = await screen.findByRole('region', { name: 'Trạng thái độ phủ và lỗi phân tích' })
    expect(within(covBar).getByText(/Đã quét: 1 \(66\.7%\)/)).toBeInTheDocument()
    expect(within(covBar).getByText('Một phần: 1')).toBeInTheDocument()
    expect(within(covBar).getByText('Loại trừ: 1')).toBeInTheDocument()
    expect(within(covBar).getByText('Tham chiếu gọi chưa nối: 9')).toBeInTheDocument()
    expect(within(covBar).queryByText(/Lỗi:/)).not.toBeInTheDocument()

    const partialRow = await screen.findByRole('treeitem', { name: 'partial.py' })
    const badge = within(partialRow).getByRole('button', { name: '1 lỗi phân tích tại partial.py' })
    await user.click(badge)

    const panel = await screen.findByRole('region', { name: 'Chi tiết lỗi phân tích' })
    expect(within(panel).getByText('IndentationError at line 14')).toBeInTheDocument()
    expect(within(panel).getByText('Kiểm tra thụt lề tại dòng 14')).toBeInTheDocument()
    await user.click(within(panel).getByRole('button', { name: 'partial.py:14' }))
    expect(onOpenCode).toHaveBeenCalledWith('partial.py', 14)
  })

  it('G004 sửa P0: xử lý parse_errors dạng object từ engine ({ total, files: [{ error_line, detail }] }) không gây crash', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const list = vi.fn(async (): Promise<ProjectDirectory> => ({
      entries: [{ path: 'broken.py', name: 'broken.py', kind: 'file' }],
      truncated: false
    }))
    installNexgraph({
      fs: { list },
      graph: {
        stats: vi.fn(async () => ({
          files: 1,
          nodes_by_kind: { file: 1 },
          edges_by_type: {},
          languages: { python: 1 },
          unresolved: 0,
          coverage: {
            candidates: 1,
            included: 1,
            partial: 1,
            excluded: 0,
            unindexed: 0,
            skipped: 0,
            failed: 0,
            coverage_pct: 100,
            unresolved_refs: 0
          },
          parse_errors: {
            total: 1,
            by_kind: { parse_partial: 1 },
            by_language: { python: 1 },
            groups: [],
            files: [
              {
                file: 'broken.py',
                language: 'python',
                phase: 'ast',
                error_line: 7,
                location: 'broken.py:7',
                kind: 'parse_partial',
                detail: 'Syntax error near line 7',
                remediation: 'Sửa cú pháp dòng 7'
              }
            ]
          }
        }))
      }
    })

    render(<TreeView projectId="p-obj" compact onOpenNode={() => {}} onOpenCode={onOpenCode} />)

    const row = await screen.findByRole('treeitem', { name: 'broken.py' })
    await user.click(within(row).getByRole('button', { name: '1 lỗi phân tích tại broken.py' }))
    const panel = await screen.findByRole('region', { name: 'Chi tiết lỗi phân tích' })
    expect(within(panel).getByText('Syntax error near line 7')).toBeInTheDocument()
    await user.click(within(panel).getByRole('button', { name: 'broken.py:7' }))
    expect(onOpenCode).toHaveBeenCalledWith('broken.py', 7)
  })

  it('Enter mở tệp thay vì kích hoạt đổi tên và ô lọc tệp lọc đúng cây compact', async () => {
    const list = vi.fn(async (_pid: string, dir?: string): Promise<ProjectDirectory> => {
      if (dir === 'src') return { entries: [{ path: 'src/app.ts', name: 'app.ts', kind: 'file' }], truncated: false }
      return {
        entries: [
          { path: 'src', name: 'src', kind: 'directory' },
          { path: 'README.md', name: 'README.md', kind: 'file' }
        ],
        truncated: false
      }
    })
    installNexgraph({ fs: { list } })
    const onOpenCode = vi.fn()
    render(<TreeView projectId="p1" compact onOpenNode={() => {}} onOpenCode={onOpenCode} />)

    const readme = await screen.findByRole('treeitem', { name: 'README.md' })
    readme.focus()
    fireEvent.keyDown(readme, { key: 'Enter' })
    expect(onOpenCode).toHaveBeenCalledWith('README.md', 1)
    expect(screen.queryByRole('textbox', { name: 'Đổi tên' })).toBeNull()

    // Nút Mở rộng cây tệp hoạt động và nạp thư mục con
    const expandAllBtn = screen.getByRole('button', { name: 'Mở rộng cây tệp' })
    expect(expandAllBtn).toBeEnabled()
    fireEvent.click(expandAllBtn)
    expect(await screen.findByRole('treeitem', { name: 'app.ts' })).toBeInTheDocument()

    // Bộ lọc tệp lọc đúng danh sách
    fireEvent.change(screen.getByRole('searchbox', { name: 'Lọc cây tệp' }), { target: { value: 'readme' } })
    expect(screen.getByRole('treeitem', { name: 'README.md' })).toBeInTheDocument()
    expect(screen.queryByRole('treeitem', { name: 'app.ts' })).toBeNull()
  })

  it('Wave 2B: sửa bug macOS Option (eventToStroke), bổ sung phím cục bộ A/Shift+A/R/Mod+F///Mod+Shift+Left/⌘↑↓/⌘⌫ và sự kiện reveal-active-file', async () => {
    const list = vi.fn(async (_pid: string, dir?: string): Promise<ProjectDirectory> => {
      if (dir === 'src') return { entries: [{ path: 'src/deep.ts', name: 'deep.ts', kind: 'file' }], truncated: false }
      return {
        entries: [
          { path: 'src', name: 'src', kind: 'directory' },
          { path: 'a.txt', name: 'a.txt', kind: 'file' },
          { path: 'z.txt', name: 'z.txt', kind: 'file' }
        ],
        truncated: false
      }
    })
    const reveal = vi.fn(async () => {})
    const trash = vi.fn(async () => {})
    const writeText = vi.fn(async () => {})
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true })
    installNexgraph({ fs: { list, createFile: vi.fn(), createDir: vi.fn(), reveal, trash } })
    const confirm = vi.spyOn(window, 'confirm').mockReturnValue(true)

    render(<TreeView projectId="p-w2b" projectPath="/repo" compact onOpenNode={() => {}} onOpenCode={() => {}} />)
    const itemA = await screen.findByRole('treeitem', { name: 'a.txt' })
    const itemZ = screen.getByRole('treeitem', { name: 'z.txt' })
    expect(getActiveLocalShortcuts().some((s) => s.scope === 'TreeView')).toBe(true)

    // macOS Option tạo ký tự chết (®, ç, Ç) nhưng eventToStroke đọc e.code nên vẫn khớp 100%
    setPlatformOverrideForTest(true)
    itemA.focus()
    fireEvent.keyDown(itemA, { key: '®', code: 'KeyR', metaKey: true, altKey: true })
    await waitFor(() => expect(reveal).toHaveBeenCalledWith('p-w2b', 'a.txt'))
    fireEvent.keyDown(itemA, { key: 'ç', code: 'KeyC', metaKey: true, altKey: true })
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('/repo/a.txt'))
    fireEvent.keyDown(itemA, { key: 'Ç', code: 'KeyC', metaKey: true, altKey: true, shiftKey: true })
    await waitFor(() => expect(writeText).toHaveBeenCalledWith('a.txt'))

    // macOS ⌘↓ / ⌘↑ nhảy cuối / đầu cây và ⌘⌫ chuyển vào Thùng rác kiểu Finder
    fireEvent.keyDown(itemA, { key: 'ArrowDown', code: 'ArrowDown', metaKey: true })
    await waitFor(() => expect(document.activeElement).toBe(itemZ))
    fireEvent.keyDown(itemZ, { key: 'ArrowUp', code: 'ArrowUp', metaKey: true })
    await waitFor(() => expect(document.activeElement).toBe(screen.getByRole('treeitem', { name: 'src' })))
    itemA.focus()
    fireEvent.keyDown(itemA, { key: 'Backspace', code: 'Backspace', metaKey: true })
    await waitFor(() => expect(trash).toHaveBeenCalledWith('p-w2b', 'a.txt'))

    // Phím cục bộ: A (tệp mới), Shift+A (thư mục mới), / và Mod+F (focus lọc), R (làm mới), Mod+Shift+← (thu gọn tất cả)
    setPlatformOverrideForTest(false)
    itemZ.focus()
    fireEvent.keyDown(itemZ, { key: 'a', code: 'KeyA' })
    expect(screen.getByRole('textbox', { name: 'Tệp mới' })).toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Tệp mới' }), { key: 'Escape', code: 'Escape' })

    itemZ.focus()
    fireEvent.keyDown(itemZ, { key: 'A', code: 'KeyA', shiftKey: true })
    expect(screen.getByRole('textbox', { name: 'Thư mục mới' })).toBeInTheDocument()
    fireEvent.keyDown(screen.getByRole('textbox', { name: 'Thư mục mới' }), { key: 'Escape', code: 'Escape' })

    itemZ.focus()
    fireEvent.keyDown(itemZ, { key: '/', code: 'Slash' })
    expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Lọc cây tệp' }))

    itemZ.focus()
    fireEvent.keyDown(itemZ, { key: 'f', code: 'KeyF', ctrlKey: true })
    expect(document.activeElement).toBe(screen.getByRole('searchbox', { name: 'Lọc cây tệp' }))

    const listCallsBefore = list.mock.calls.length
    itemZ.focus()
    fireEvent.keyDown(itemZ, { key: 'r', code: 'KeyR' })
    await waitFor(() => expect(list.mock.calls.length).toBeGreaterThan(listCallsBefore))

    // Sự kiện nexgraph:reveal-active-file mở thư mục cha và focus tệp đích
    act(() => {
      window.dispatchEvent(new CustomEvent('nexgraph:reveal-active-file', { detail: { path: 'src/deep.ts' } }))
    })
    const deep = await screen.findByRole('treeitem', { name: 'deep.ts' })
    expect(deep).toBeVisible()
    await waitFor(() => expect(document.activeElement).toBe(deep))

    // Ctrl+Shift+← thu gọn tất cả thư mục
    fireEvent.keyDown(deep, { key: 'ArrowLeft', code: 'ArrowLeft', ctrlKey: true, shiftKey: true })
    await waitFor(() => expect(screen.queryByRole('treeitem', { name: 'deep.ts' })).toBeNull())
    confirm.mockRestore()
  })

})
