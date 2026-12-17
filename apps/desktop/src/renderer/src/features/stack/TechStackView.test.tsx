// @vitest-environment jsdom
import type { TechStackData } from '@nexgraph/contracts/m2-views'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { TechStackView, buildStackCsv, buildStackMarkdown, buildStackRadarSvg, pickRadarLabels } from './TechStackView'

function sampleStack(): TechStackData {
  return {
    manifests: [
      {
        path: 'package.json',
        ecosystem: 'npm',
        kind: 'node',
        has_lockfile: true,
        lockfile_path: 'pnpm-lock.yaml',
        dependency_count: 3
      },
      {
        path: 'engine/pyproject.toml',
        ecosystem: 'pypi',
        kind: 'python',
        has_lockfile: true,
        lockfile_path: 'engine/uv.lock',
        dependency_count: 1
      }
    ],
    dependencies: [
      {
        id: 'npm:react',
        name: 'react',
        ecosystem: 'npm',
        version: '^19.0.0',
        resolved_version: '19.1.0',
        license: 'MIT',
        category: 'ui',
        manifest_path: 'package.json',
        line: 12,
        import_count: 42,
        unused_declared: false,
        radar_ring: 'Adopt'
      },
      {
        id: 'npm:lodash',
        name: 'lodash',
        ecosystem: 'npm',
        version: '^4.17.21',
        license: 'MIT',
        category: 'other',
        manifest_path: 'package.json',
        line: 18,
        import_count: 0,
        unused_declared: true,
        radar_ring: 'Hold'
      },
      {
        id: 'pypi:fastapi',
        name: 'fastapi',
        ecosystem: 'pypi',
        version: '>=0.115',
        resolved_version: '0.115.6',
        license: 'MIT',
        category: 'web',
        manifest_path: 'engine/pyproject.toml',
        line: 9,
        import_count: 14,
        unused_declared: false,
        radar_ring: 'Trial'
      }
    ],
    stats: {
      total_manifests: 2,
      total_dependencies: 3,
      unused_declared: 1,
      ecosystems: { npm: 2, pypi: 1 }
    },
    confidence: 'EXTRACTED'
  }
}

describe('TechStackView', () => {
  it('hiển thị EmptyStateGuide khi dự án có 0 manifest và 0 phụ thuộc', () => {
    const empty: TechStackData = {
      manifests: [],
      dependencies: [],
      stats: { total_manifests: 0, total_dependencies: 0, unused_declared: 0, ecosystems: {} }
    }
    render(<TechStackView projectId="p1" data={empty} onOpenCode={vi.fn()} />)
    expect(screen.getByRole('heading', { name: 'Không phát hiện manifest phụ thuộc' })).toBeInTheDocument()
    expect(screen.getByText('package.json')).toBeInTheDocument()
    expect(screen.getByText('Cargo.toml')).toBeInTheDocument()
  })

  it('hiển thị Tech Radar SVG/grid và bảng phụ thuộc; lọc theo ecosystem, category, unused_declared và tìm kiếm', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    render(<TechStackView projectId="p1" data={sampleStack()} onOpenCode={onOpenCode} />)

    // Radar SVG + ring cards
    expect(screen.getByRole('img', { name: /Biểu đồ Tech Radar/ })).toBeInTheDocument()
    expect(screen.getByRole('region', { name: 'Tech Radar' })).toBeInTheDocument()

    // Table shows library, resolved version, license, unused_declared badge
    const tableRegion = screen.getByRole('region', { name: 'Bảng thư viện phụ thuộc' })
    expect(within(tableRegion).getByText('react')).toBeInTheDocument()
    expect(within(tableRegion).getByText('lodash')).toBeInTheDocument()
    expect(within(tableRegion).getByText('fastapi')).toBeInTheDocument()
    expect(within(tableRegion).getByText('unused_declared')).toBeInTheDocument()

    // Filter unused_declared only
    await user.click(screen.getByRole('button', { name: /Chỉ xem chưa dùng/ }))
    expect(within(tableRegion).getByText('lodash')).toBeInTheDocument()
    expect(within(tableRegion).queryByText('react')).not.toBeInTheDocument()

    // Turn off unused toggle, filter ecosystem = pypi
    await user.click(screen.getByRole('button', { name: /Chỉ xem chưa dùng/ }))
    await user.selectOptions(screen.getByRole('combobox', { name: /hệ sinh thái/i }), 'pypi')
    expect(within(tableRegion).getByText('fastapi')).toBeInTheDocument()
    expect(within(tableRegion).queryByText('react')).not.toBeInTheDocument()

    // Reset ecosystem and filter by category = ui
    await user.selectOptions(screen.getByRole('combobox', { name: /hệ sinh thái/i }), 'ALL')
    await user.selectOptions(screen.getByRole('combobox', { name: /nhóm chức năng/i }), 'ui')
    expect(within(tableRegion).getByText('react')).toBeInTheDocument()
    expect(within(tableRegion).queryByText('fastapi')).not.toBeInTheDocument()

    // Click manifest link opens code
    await user.click(within(tableRegion).getByRole('button', { name: /package\.json:12/ }))
    expect(onOpenCode).toHaveBeenCalledWith('package.json', 12)
  })

  it('hỗ trợ xuất Markdown/CSV/SVG, Hỏi Nex và Ghim vào Báo cáo', async () => {
    const user = userEvent.setup()
    const onExport = vi.fn()
    const onAskNex = vi.fn()
    const onPinReport = vi.fn()
    const stack = sampleStack()

    render(
      <TechStackView
        projectId="p1"
        data={stack}
        onOpenCode={vi.fn()}
        onExport={onExport}
        onAskNex={onAskNex}
        onPinReport={onPinReport}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Xuất' }))
    await user.click(screen.getByRole('menuitem', { name: /CSV/ }))
    expect(onExport).toHaveBeenCalledWith('csv', stack)

    await user.click(screen.getByRole('button', { name: /Hỏi Nex/ }))
    expect(onAskNex).toHaveBeenCalledWith(expect.objectContaining({ viewId: 'stack' }))

    await user.click(screen.getByRole('button', { name: /Ghim vào Báo cáo/ }))
    expect(onPinReport).toHaveBeenCalledWith(expect.objectContaining({ view_id: 'stack', kind: 'table' }))

    expect(buildStackMarkdown(stack)).toContain('unused_declared')
    expect(buildStackCsv(stack)).toContain('npm,^19.0.0,19.1.0,MIT,ui,42,false,Adopt')
    expect(buildStackRadarSvg(stack.dependencies)).toContain('<svg')
    expect(
      buildStackRadarSvg([
        {
          name: 'pydantic',
          ecosystem: 'pypi',
          version: '>=2.0',
          category: 'web',
          is_dev: false,
          manifest_file: 'pyproject.toml',
          import_files_count: 9,
          unused_declared: false,
          radar_ring: 'Adopt'
        }
      ])
    ).toContain('pydantic')
  })
})

describe('pickRadarLabels', () => {
  const blip = (id: string, x: number, y: number, n: number) => ({ dep: { id, name: id, import_count: n }, x, y })

  it('ưu tiên thư viện import nhiều và bỏ nhãn chồng lên nhãn đã chọn', () => {
    const picked = pickRadarLabels(
      [blip('lodash', 100, 100, 5), blip('react', 102, 104, 50), blip('zod', 100, 200, 1)],
      10
    )
    expect([...picked]).toEqual(['react', 'zod'])
  })

  it('tôn trọng giới hạn số nhãn và bỏ nhãn tràn khung', () => {
    expect(pickRadarLabels([blip('a', 10, 10, 3), blip('b', 10, 60, 2), blip('c', 10, 120, 1)], 2).size).toBe(2)
    expect(pickRadarLabels([blip('very-long-package-name', 380, 50, 9)], 5).size).toBe(0)
  })
})
