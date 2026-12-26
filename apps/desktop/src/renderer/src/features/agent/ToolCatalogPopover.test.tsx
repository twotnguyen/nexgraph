// @vitest-environment jsdom
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  buildToolCatalog,
  deleteQueryTemplateFromPrefs,
  filterToolCatalog,
  formatToolCatalogMentionText,
  QUERY_STUDIO_PREFS_KEY,
  readQueryTemplatesFromPrefs,
  resolveCatalogToolAlias,
  saveQueryTemplateToPrefs,
  validateQueryTemplateInput
} from '../../../../main/features/agent/tool-catalog'
import {
  STUDIO_READ_ONLY_TOOLS,
  ToolCatalogPopover,
  type QueryStudioTemplateView
} from './ToolCatalogPopover'

describe('G041 tool-catalog (main)', () => {
  const tempDirs: string[] = []

  const makeTempPrefs = (initial: Record<string, unknown> = {}): string => {
    const dir = mkdtempSync(join(tmpdir(), 'ng-tool-catalog-'))
    tempDirs.push(dir)
    const file = join(dir, 'prefs.json')
    writeFileSync(file, JSON.stringify(initial), 'utf8')
    return file
  }

  afterEach(() => {
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop()
      if (dir) rmSync(dir, { recursive: true, force: true })
    }
  })

  it('phản ánh đúng nhãn quyền theo chế độ ask / plan / edit và allowCommands', () => {
    const askCatalog = buildToolCatalog({ mode: 'ask', execution: { allowCommands: false } })
    const planCatalog = buildToolCatalog({ mode: 'plan', execution: { allowCommands: true } })
    const editNoCmd = buildToolCatalog({ mode: 'edit', execution: { allowCommands: false } })
    const editWithCmd = buildToolCatalog({ mode: 'edit', execution: { allowCommands: true } })

    const byName = (report: ReturnType<typeof buildToolCatalog>, name: string) =>
      report.tools.find((t) => t.name === name)

    // ask & plan: chỉ đọc; edit/write/shell/remember đều bị tắt
    for (const report of [askCatalog, planCatalog]) {
      expect(byName(report, 'nexgraph_search')).toMatchObject({
        effect: 'read_only',
        permission_label: 'read_only',
        loaded_in_runtime: true
      })
      expect(byName(report, 'edit')).toMatchObject({
        effect: 'blocked',
        permission_label: 'disabled',
        loaded_in_runtime: false,
        aliases: []
      })
      expect(byName(report, 'write')).toMatchObject({
        effect: 'blocked',
        permission_label: 'disabled'
      })
      expect(byName(report, 'shell')).toMatchObject({
        effect: 'blocked',
        permission_label: 'disabled',
        aliases: []
      })
      expect(byName(report, 'nexgraph_remember')).toMatchObject({
        effect: 'blocked',
        permission_label: 'disabled',
        aliases: []
      })
      expect(byName(report, 'webfetch')).toMatchObject({
        effect: 'ask',
        permission_label: 'write_gated'
      })
    }

    // edit + allowCommands=false: edit/write/remember sang write_gated, shell vẫn disabled
    expect(byName(editNoCmd, 'edit')).toMatchObject({
      effect: 'ask',
      permission_label: 'write_gated',
      loaded_in_runtime: true
    })
    expect(byName(editNoCmd, 'nexgraph_remember')).toMatchObject({
      effect: 'ask',
      permission_label: 'write_gated'
    })
    expect(byName(editNoCmd, 'shell')).toMatchObject({
      effect: 'blocked',
      permission_label: 'disabled',
      aliases: []
    })

    // edit + allowCommands=true: shell mở ở trạng thái write_gated và có alias run_process
    expect(byName(editWithCmd, 'shell')).toMatchObject({
      effect: 'ask',
      permission_label: 'write_gated',
      loaded_in_runtime: true,
      aliases: ['run_process']
    })
  })

  it('tôn trọng P0-16: subagent luôn disabled mặc định và chỉ mở khi bật có kiểm soát + xác minh cô lập', () => {
    for (const mode of ['ask', 'plan', 'edit'] as const) {
      const defaultCatalog = buildToolCatalog({ mode })
      expect(defaultCatalog.subagentEnabled).toBe(false)
      const subDefault = defaultCatalog.tools.find((t) => t.name === 'subagent')
      expect(subDefault).toMatchObject({
        effect: 'blocked',
        permission_label: 'disabled',
        loaded_in_runtime: false,
        aliases: []
      })
      expect(subDefault?.blocked_reason).toContain('P0-16')

      // Nếu bật nhưng chưa xác minh cô lập 3 tầng -> vẫn fail-closed disabled
      const unverified = buildToolCatalog({
        mode,
        subagentControl: { enabled: true, isolationVerified: false }
      })
      expect(unverified.subagentEnabled).toBe(false)
      expect(unverified.tools.find((t) => t.name === 'subagent')?.permission_label).toBe('disabled')
    }

    const controlledAsk = buildToolCatalog({
      mode: 'ask',
      subagentControl: { enabled: true, isolationVerified: true }
    })
    expect(controlledAsk.subagentEnabled).toBe(true)
    expect(controlledAsk.tools.find((t) => t.name === 'subagent')).toMatchObject({
      effect: 'read_only',
      permission_label: 'read_only',
      loaded_in_runtime: true
    })

    const controlledEdit = buildToolCatalog({
      mode: 'edit',
      subagentControl: { enabled: true, isolationVerified: true }
    })
    expect(controlledEdit.tools.find((t) => t.name === 'subagent')).toMatchObject({
      effect: 'read_only',
      permission_label: 'read_only',
      loaded_in_runtime: true
    })
  })

  it('loại bỏ alias của tool bị cấm theo mode hoặc profile và lọc theo nhóm/tìm kiếm', () => {
    const profileBlocked = buildToolCatalog({
      mode: 'edit',
      execution: { allowCommands: true },
      disabledTools: ['read', 'get_impact']
    })

    const readTool = profileBlocked.tools.find((t) => t.name === 'nexgraph_read_file')
    expect(readTool).toMatchObject({
      effect: 'blocked',
      permission_label: 'disabled',
      aliases: []
    })
    expect(resolveCatalogToolAlias(profileBlocked, 'read').allowed).toBe(false)
    expect(resolveCatalogToolAlias(profileBlocked, 'get_impact').allowed).toBe(false)
    expect(resolveCatalogToolAlias(profileBlocked, 'spawn_subagent').allowed).toBe(false)
    expect(resolveCatalogToolAlias(profileBlocked, 'search')).toMatchObject({
      allowed: true,
      entry: { name: 'nexgraph_search' }
    })

    const filteredGraph = filterToolCatalog(profileBlocked, {
      group: 'graph',
      permission: 'read_only',
      search: 'neighbor'
    })
    expect(filteredGraph.map((t) => t.name)).toEqual(['nexgraph_get_neighbors'])

    const onlyActive = filterToolCatalog(profileBlocked, { includeDisabled: false })
    expect(onlyActive.some((t) => t.name === 'subagent')).toBe(false)
    expect(onlyActive.some((t) => t.name === 'nexgraph_read_file')).toBe(false)

    const mentionText = formatToolCatalogMentionText(profileBlocked)
    expect(mentionText).toContain('## @tools.catalog')
    expect(mentionText).toContain('Subagent (P0-16): TẮT')
  })

  it('lưu và đọc mẫu truy vấn Query Studio an toàn trong prefs.json, giữ nguyên khoá khác và chặn tool ghi/đệ quy', () => {
    const prefsPath = makeTempPrefs({ aiRuntime: 'nex', mcpPort: 7331 })

    const saved = saveQueryTemplateToPrefs(prefsPath, {
      name: '  Truy vết Auth\u202E  ',
      description: 'Tìm caller với sk-testsecret12345',
      projectId: 'proj-1',
      steps: [
        { id: 's1', tool: 'search', params: { query: 'AuthService', limit: 5 } },
        { id: 's2', tool: 'get_neighbors', params: { direction: 'in' }, depends_on: 's1', ref_field: 'node_id' }
      ]
    })

    expect(saved.readOnly).toBe(true)
    expect(saved.name).not.toContain('\u202E')
    expect(saved.description).toContain('sk-***')
    expect(saved.description).not.toContain('sk-testsecret12345')

    const rawOnDisk = JSON.parse(readFileSync(prefsPath, 'utf8')) as Record<string, unknown>
    expect(rawOnDisk.aiRuntime).toBe('nex')
    expect(rawOnDisk.mcpPort).toBe(7331)
    expect(rawOnDisk[QUERY_STUDIO_PREFS_KEY]).toBeTruthy()

    const loaded = readQueryTemplatesFromPrefs(prefsPath, 'proj-1')
    expect(loaded).toHaveLength(1)
    expect(loaded[0].steps).toHaveLength(2)

    expect(deleteQueryTemplateFromPrefs(prefsPath, saved.id)).toBe(true)
    expect(readQueryTemplatesFromPrefs(prefsPath, 'proj-1')).toHaveLength(0)

    // Chặn tool ghi, đệ quy batch_query, SQL/Cypher tự do và vượt quá 10 bước
    expect(
      validateQueryTemplateInput({
        name: 'Bad write',
        steps: [{ id: 's1', tool: 'edit', params: { path: 'a.ts' } }]
      }).ok
    ).toBe(false)

    expect(
      validateQueryTemplateInput({
        name: 'Recursive batch',
        steps: [{ id: 's1', tool: 'batch_query', params: {} }]
      }).ok
    ).toBe(false)

    expect(
      validateQueryTemplateInput({
        name: 'Raw SQL',
        steps: [{ id: 's1', tool: 'search', params: { sql: 'SELECT * FROM nut' } }]
      }).ok
    ).toBe(false)

    expect(
      validateQueryTemplateInput({
        name: 'Too many steps',
        steps: Array.from({ length: 11 }, (_, idx) => ({
          id: `s${idx + 1}`,
          tool: 'search',
          params: { query: 'x' }
        }))
      }).ok
    ).toBe(false)
  })
})

describe('G041 ToolCatalogPopover (renderer)', () => {
  beforeEach(() => {
    window.localStorage.clear()
  })

  afterEach(() => {
    cleanup()
  })

  it('lọc đúng danh mục theo chế độ ask / plan / edit, cảnh báo tool bị tắt và ẩn khi bật toggle', async () => {
    const user = userEvent.setup()
    const onInsert = vi.fn()

    const { rerender } = render(
      <ToolCatalogPopover mode="ask" allowCommands={false} onInsert={onInsert} />
    )

    expect(screen.getByTestId('catalog-mode-badge')).toHaveTextContent('Hỏi')
    expect(screen.getByTestId('catalog-subagent-badge')).toHaveTextContent('Subagent: TẮT (P0-16)')

    // Trong ask: edit, shell, subagent đều ở trạng thái disabled kèm cảnh báo và không có nút chèn
    const editCardAsk = screen.getByTestId('tool-entry-edit')
    expect(editCardAsk).toHaveAttribute('data-permission', 'disabled')
    expect(within(editCardAsk).getByRole('note')).toHaveTextContent('Chế độ Hỏi chỉ đọc')
    expect(within(editCardAsk).queryByRole('button', { name: /Chèn công cụ/i })).toBeNull()

    const subagentCard = screen.getByTestId('tool-entry-subagent')
    expect(subagentCard).toHaveAttribute('data-permission', 'disabled')
    expect(within(subagentCard).getByRole('note')).toHaveTextContent('P0-16')

    // Chuyển sang plan: vẫn giữ edit và shell ở trạng thái disabled
    rerender(<ToolCatalogPopover mode="plan" allowCommands={true} onInsert={onInsert} />)
    expect(screen.getByTestId('catalog-mode-badge')).toHaveTextContent('Kế hoạch')
    expect(screen.getByTestId('tool-entry-edit')).toHaveAttribute('data-permission', 'disabled')
    expect(screen.getByTestId('tool-entry-shell')).toHaveAttribute('data-permission', 'disabled')

    // Chuyển sang edit + allowCommands=true: edit và shell sang write_gated, subagent vẫn P0-16 disabled
    rerender(<ToolCatalogPopover mode="edit" allowCommands={true} onInsert={onInsert} />)
    expect(screen.getByTestId('catalog-mode-badge')).toHaveTextContent('Sửa')
    expect(screen.getByTestId('tool-entry-edit')).toHaveAttribute('data-permission', 'write_gated')
    expect(screen.getByTestId('tool-entry-shell')).toHaveAttribute('data-permission', 'write_gated')
    expect(screen.getByTestId('tool-entry-subagent')).toHaveAttribute('data-permission', 'disabled')

    // Bật "Ẩn công cụ bị tắt": subagent bị ẩn khỏi danh sách
    await user.click(screen.getByLabelText('Ẩn công cụ bị tắt'))
    expect(screen.queryByTestId('tool-entry-subagent')).toBeNull()

    // Tìm kiếm & lọc theo nhóm
    await user.selectOptions(screen.getByLabelText('Lọc theo nhóm công cụ'), 'graph')
    await user.type(screen.getByLabelText('Tìm công cụ'), 'nexgraph_search')
    expect(screen.getByTestId('tool-entry-nexgraph_search')).toBeInTheDocument()
    expect(screen.queryByTestId('tool-entry-nexgraph_get_node')).toBeNull()
  })

  it('chèn @tools.catalog và công cụ được chọn vào composer', async () => {
    const user = userEvent.setup()
    const onInsert = vi.fn()

    render(<ToolCatalogPopover mode="ask" onInsert={onInsert} />)

    await user.click(screen.getByRole('button', { name: 'Chèn @tools.catalog' }))
    expect(onInsert).toHaveBeenCalledWith('@tools.catalog')

    await user.click(screen.getByRole('button', { name: 'Chèn công cụ nexgraph_search' }))
    expect(onInsert).toHaveBeenCalledWith('@tools.catalog nexgraph_search')
  })

  it('hỗ trợ Query Studio mini: chỉ cho tool READ_ONLY, lưu, nạp lại, chèn vào composer và xoá mẫu', async () => {
    const user = userEvent.setup()
    const onInsert = vi.fn()
    const savedStore: QueryStudioTemplateView[] = []
    const onSaveTemplate = vi.fn(async (draft) => {
      const created: QueryStudioTemplateView = {
        id: `tpl-${savedStore.length + 1}`,
        version: 1,
        name: draft.name,
        description: draft.description,
        projectId: draft.projectId,
        steps: draft.steps,
        readOnly: true,
        createdAt: 1000,
        updatedAt: 1000
      }
      savedStore.unshift(created)
      return created
    })

    render(
      <ToolCatalogPopover
        mode="ask"
        projectId="proj-demo"
        initialTab="studio"
        onInsert={onInsert}
        onSaveTemplate={onSaveTemplate}
      />
    )

    const studio = screen.getByTestId('query-studio-mini')
    expect(studio).toBeInTheDocument()

    // Kiểm tra danh sách công cụ trong Query Studio chỉ chứa READ_ONLY whitelist
    const stepToolSelect = screen.getByLabelText('Công cụ bước step_1') as HTMLSelectElement
    const optionValues = Array.from(stepToolSelect.options).map((o) => o.value)
    expect(optionValues).toEqual([...STUDIO_READ_ONLY_TOOLS])
    expect(optionValues).not.toContain('edit')
    expect(optionValues).not.toContain('batch_query')

    // Lưu khi tên rỗng -> báo lỗi xác thực
    await user.click(screen.getByRole('button', { name: 'Lưu mẫu' }))
    expect(screen.getByRole('alert')).toHaveTextContent('Vui lòng nhập tên mẫu truy vấn')

    // Nhập tên mẫu, thêm bước đọc và lưu
    await user.type(screen.getByLabelText('Tên mẫu truy vấn'), 'Caller Auth 2 bước')
    await user.click(screen.getByRole('button', { name: 'Thêm bước đọc' }))
    expect(screen.getByTestId('studio-step-step_3')).toBeInTheDocument()

    await user.click(screen.getByRole('button', { name: 'Lưu mẫu' }))
    expect(onSaveTemplate).toHaveBeenCalledTimes(1)
    expect(screen.getByTestId('saved-template-tpl-1')).toBeInTheDocument()

    // Sửa bước tạm rồi nạp lại mẫu đã lưu để kiểm tra gọi lại đúng mẫu
    await user.click(screen.getByRole('button', { name: 'Xoá bước step_3' }))
    expect(screen.queryByTestId('studio-step-step_3')).toBeNull()

    await user.click(screen.getByRole('button', { name: 'Nạp mẫu' }))
    expect(screen.getByTestId('studio-step-step_3')).toBeInTheDocument()
    expect(screen.getByLabelText('Tên mẫu truy vấn')).toHaveValue('Caller Auth 2 bước')

    // Chèn mẫu vào composer
    await user.click(screen.getByRole('button', { name: 'Chèn vào composer' }))
    expect(onInsert).toHaveBeenCalledTimes(1)
    const insertedText = onInsert.mock.calls[0][0] as string
    expect(insertedText).toContain('@tools.catalog query_template="Caller Auth 2 bước"')
    expect(insertedText).toContain('"tool":"search"')
    expect(insertedText).toContain('"tool":"get_neighbors"')

    // Xoá mẫu
    await user.click(screen.getByRole('button', { name: 'Xoá mẫu Caller Auth 2 bước' }))
    expect(screen.queryByTestId('saved-template-tpl-1')).toBeNull()
  })

  it('tự lưu/nạp localStorage khi không truyền callbacks và đóng popover bằng Escape', async () => {
    const user = userEvent.setup()
    const onInsert = vi.fn()
    const onClose = vi.fn()

    const { unmount } = render(
      <ToolCatalogPopover
        mode="ask"
        projectId="proj-local"
        initialTab="studio"
        onInsert={onInsert}
        onClose={onClose}
      />
    )

    await user.type(screen.getByLabelText('Tên mẫu truy vấn'), 'Mẫu cục bộ')
    await user.click(screen.getByRole('button', { name: 'Lưu mẫu' }))
    expect(screen.getByText('Mẫu cục bộ')).toBeInTheDocument()

    fireEvent.keyDown(screen.getByTestId('tool-catalog-popover'), { key: 'Escape' })
    expect(onClose).toHaveBeenCalledTimes(1)

    unmount()

    // Render lại: đọc lại được mẫu đã lưu từ localStorage
    render(
      <ToolCatalogPopover
        mode="ask"
        projectId="proj-local"
        initialTab="studio"
        onInsert={onInsert}
      />
    )
    expect(screen.getByText('Mẫu cục bộ')).toBeInTheDocument()
  })

  it('bắt lỗi async từ onRunTemplate và onDeleteTemplate, hiển thị qua role="alert" thay vì nuốt/văng unhandled rejection', async () => {
    const user = userEvent.setup()
    const onInsert = vi.fn()
    const tpl: QueryStudioTemplateView = {
      id: 'tpl-err-1',
      version: 1,
      name: 'Mẫu lỗi IPC',
      projectId: 'proj-err',
      steps: [{ id: 's1', tool: 'search', params: { query: 'auth' } }],
      readOnly: true,
      createdAt: 1000,
      updatedAt: 1000
    }
    const onRunTemplate = vi.fn(async () => {
      throw new Error('Engine không phản hồi kịp. Hãy thử lại.')
    })
    const onDeleteTemplate = vi.fn(async () => {
      throw new Error('Không ghi được prefs.json.')
    })

    render(
      <ToolCatalogPopover
        mode="ask"
        projectId="proj-err"
        initialTab="studio"
        templates={[tpl]}
        onInsert={onInsert}
        onRunTemplate={onRunTemplate}
        onDeleteTemplate={onDeleteTemplate}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Chạy thử' }))
    expect(onRunTemplate).toHaveBeenCalledTimes(1)
    expect(await screen.findByRole('alert')).toHaveTextContent('Engine không phản hồi kịp. Hãy thử lại.')

    await user.click(screen.getByRole('button', { name: 'Xoá mẫu Mẫu lỗi IPC' }))
    expect(onDeleteTemplate).toHaveBeenCalledWith('tpl-err-1')
    expect(await screen.findByRole('alert')).toHaveTextContent('Không ghi được prefs.json.')
    expect(screen.getByTestId('saved-template-tpl-err-1')).toBeInTheDocument()
  })

  it('SH-BUG-1: chế độ embedded dùng role="region" thay vì role="dialog" tĩnh', () => {
    render(<ToolCatalogPopover open embedded mode="ask" onInsert={vi.fn()} />)
    expect(screen.queryByRole('dialog')).toBeNull()
    expect(screen.getByRole('region', { name: /Danh mục công cụ @tools\.catalog/ })).toBeInTheDocument()
  })
})
