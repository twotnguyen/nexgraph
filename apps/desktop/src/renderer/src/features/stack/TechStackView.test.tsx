// @vitest-environment jsdom
import type { TechStackData } from '@nexgraph/contracts/m2-views'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { buildStackCsv, buildStackMarkdown, buildStackRadarSvg, pickRadarLabels, TechStackView } from './TechStackView'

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

  it('E06: phân loại Đã dùng / Chỉ trong lockfile / Re-export / Động, hiện deprecation có nguồn phiên bản và nhảy tới caller thực tế', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const onExport = vi.fn().mockRejectedValueOnce(new Error('Xuất stack lỗi'))

    const stackM3: TechStackData = {
      manifests: [
        {
          path: 'package.json',
          ecosystem: 'npm',
          kind: 'node',
          has_lockfile: true,
          lockfile_path: 'pnpm-lock.yaml',
          dependency_count: 4
        }
      ],
      dependencies: [
        {
          id: 'npm:pkg-p',
          name: 'pkg-p',
          ecosystem: 'npm',
          version: '^1.0.0',
          category: 'web',
          manifest_path: 'package.json',
          line: 10,
          import_count: 2,
          unused_declared: false,
          usage_kind: 'direct_import',
          radar_ring: 'Adopt'
        },
        {
          id: 'npm:pkg-q',
          name: 'pkg-q',
          ecosystem: 'npm',
          version: '2.0.0',
          category: 'other',
          manifest_path: 'pnpm-lock.yaml',
          line: 50,
          import_count: 0,
          unused_declared: false,
          usage_kind: 'lockfile_only',
          radar_ring: 'Assess'
        },
        {
          id: 'npm:pkg-r',
          name: 'pkg-r',
          ecosystem: 'npm',
          version: '^3.1.0',
          category: 'ui',
          manifest_path: 'package.json',
          line: 14,
          import_count: 1,
          unused_declared: false,
          usage_kind: 're_export',
          reexported_from: ['src/shared/index.ts'],
          radar_ring: 'Trial'
        },
        {
          id: 'npm:pkg-t',
          name: 'pkg-t',
          ecosystem: 'npm',
          version: '^0.9.0',
          category: 'other',
          manifest_path: 'package.json',
          line: 18,
          import_count: 1,
          unused_declared: false,
          usage_kind: 'dynamic_import',
          radar_ring: 'Hold'
        }
      ],
      usage_details: [
        {
          name: 'pkg-p',
          ecosystem: 'npm',
          version: '^1.0.0',
          dependency_kind: 'runtime',
          usage_kind: 'direct_import',
          import_sites: [{ file: 'src/api/client.ts', line: 7, symbol: 'createClient' }],
          deprecations: []
        },
        {
          name: 'pkg-q',
          ecosystem: 'npm',
          version: '2.0.0',
          dependency_kind: 'runtime',
          usage_kind: 'lockfile_only',
          import_sites: [],
          lockfile_only_note: 'Chỉ có trong pnpm-lock.yaml; chưa đủ bằng chứng để tự gỡ.',
          deprecations: []
        },
        {
          name: 'pkg-r',
          ecosystem: 'npm',
          version: '^3.1.0',
          dependency_kind: 'runtime',
          usage_kind: 're_export',
          import_sites: [{ file: 'src/pages/home.tsx', line: 12, symbol: 'Button', via_reexport: true }],
          reexport_chains: [['pkg-r', 'src/shared/index.ts', 'src/pages/home.tsx']],
          deprecations: []
        },
        {
          name: 'pkg-t',
          ecosystem: 'npm',
          version: '^0.9.0',
          dependency_kind: 'runtime',
          usage_kind: 'dynamic_import',
          import_sites: [{ file: 'src/plugins/loader.ts', line: 25, symbol: 'loadPlugin' }],
          deprecations: []
        }
      ],
      deprecations: [
        {
          package_name: 'pkg-p',
          ecosystem: 'npm',
          current_version: '1.0.0',
          deprecated_api: 'legacyConnect()',
          reason: 'API cũ sẽ bị bỏ ở bản 2.0',
          migration_hint: 'Chuyển sang connectV2()',
          version_source: 'package.json',
          affected_callers: [{ file: 'src/api/legacy.ts', line: 44 }]
        },
        {
          package_name: 'pkg-no-source',
          ecosystem: 'npm',
          current_version: null,
          reason: 'Không có nguồn phiên bản',
          version_source: '',
          affected_callers: []
        }
      ],
      stats: {
        total_manifests: 1,
        total_dependencies: 4,
        unused_declared: 0,
        ecosystems: { npm: 4 }
      },
      confidence: 'EXTRACTED'
    }

    render(
      <TechStackView
        projectId="p1"
        data={stackM3}
        onOpenCode={onOpenCode}
        onExport={onExport}
      />
    )

    // 4 nhóm phân loại sử dụng trên Radar
    const usageGroup = screen.getByRole('group', { name: 'Phân loại sử dụng thực tế' })
    expect(within(usageGroup).getByRole('button', { name: /Đã dùng \(imported\) \(1\)/ })).toBeInTheDocument()
    expect(within(usageGroup).getByRole('button', { name: /Chỉ trong lockfile \(1\)/ })).toBeInTheDocument()
    expect(within(usageGroup).getByRole('button', { name: /Re-export \(1\)/ })).toBeInTheDocument()
    expect(within(usageGroup).getByRole('button', { name: /Động \(1\)/ })).toBeInTheDocument()

    // Deprecation có nguồn phiên bản hiển thị; deprecation thiếu version_source bị lọc
    const depSection = screen.getByRole('region', { name: 'Cảnh báo Deprecation' })
    expect(within(depSection).getByText('legacyConnect()')).toBeInTheDocument()
    expect(within(depSection).getByText('package.json')).toBeInTheDocument()
    expect(within(depSection).queryByText('pkg-no-source')).not.toBeInTheDocument()

    await user.click(within(depSection).getByRole('button', { name: /src\/api\/legacy\.ts:44/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/api/legacy.ts', 44)

    // Lọc theo Re-export và mở caller inspector
    await user.click(within(usageGroup).getByRole('button', { name: /Re-export \(1\)/ }))
    const tableRegion = screen.getByRole('region', { name: 'Bảng thư viện phụ thuộc' })
    expect(within(tableRegion).getByText('pkg-r')).toBeInTheDocument()
    expect(within(tableRegion).queryByText('pkg-p')).not.toBeInTheDocument()

    await user.click(within(tableRegion).getByRole('button', { name: 'pkg-r' }))
    const callerInspector = screen.getByRole('region', { name: 'Chi tiết caller & sử dụng thư viện' })
    expect(within(callerInspector).getByText(/pkg-r → src\/shared\/index\.ts → src\/pages\/home\.tsx/)).toBeInTheDocument()
    await user.click(within(callerInspector).getByRole('button', { name: /src\/pages\/home\.tsx:12/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/pages/home.tsx', 12)

    // Kiểm tra thông điệp an toàn khi chọn gói Chỉ trong lockfile
    await user.click(within(usageGroup).getByRole('button', { name: /Chỉ trong lockfile \(1\)/ }))
    await user.click(within(tableRegion).getByRole('button', { name: 'pkg-q' }))
    expect(screen.getByText(/chưa đủ bằng chứng để tự gỡ/i)).toBeInTheDocument()

    // Lỗi IPC không bị nuốt
    await user.click(screen.getByRole('button', { name: 'Xuất' }))
    await user.click(screen.getByRole('menuitem', { name: /CSV/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Xuất stack lỗi')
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

  it('VQA-P2-08: lớp nhãn Tech Radar SVG vẽ sau lớp chấm tròn để chấm không đè lên chữ', () => {
    const { container } = render(<TechStackView projectId="p1" data={sampleStack()} onOpenCode={vi.fn()} />)
    const svg = container.querySelector('.stack-radar-svg')
    expect(svg).not.toBeNull()
    const dots = svg?.querySelector('.stack-radar-dots')
    const labels = svg?.querySelector('.stack-radar-labels')
    expect(dots).not.toBeNull()
    expect(labels).not.toBeNull()
    // DOCUMENT_POSITION_FOLLOWING (4) xác nhận lớp nhãn nằm sau toàn bộ chấm tròn trong thứ tự vẽ SVG.
    expect(dots && labels ? (dots.compareDocumentPosition(labels) & Node.DOCUMENT_POSITION_FOLLOWING) !== 0 : false).toBe(true)
  })
})
