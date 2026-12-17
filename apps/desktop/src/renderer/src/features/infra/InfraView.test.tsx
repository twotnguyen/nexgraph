// @vitest-environment jsdom
import type { InfraConfigData } from '@nexgraph/contracts/m2-views'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { InfraView, buildInfraCsv, buildInfraMarkdown, buildInfraMermaid } from './InfraView'

function sampleInfra(): InfraConfigData {
  return {
    containers: [
      {
        id: 'api',
        name: 'api',
        kind: 'compose_service',
        image: 'node:22-alpine',
        ports: ['3000:3000'],
        depends_on: ['postgres'],
        env_keys: ['DATABASE_URL', 'JWT_SECRET'],
        file: 'docker-compose.yml',
        line: 5
      },
      {
        id: 'postgres',
        name: 'postgres',
        kind: 'compose_service',
        image: 'postgres:16',
        ports: ['5432:5432'],
        file: 'docker-compose.yml',
        line: 22
      }
    ],
    pipelines: [
      {
        id: 'ci',
        name: 'CI',
        provider: 'github_actions',
        triggers: ['push', 'pull_request'],
        file: '.github/workflows/ci.yml',
        line: 1,
        steps: [
          { id: 's1', name: 'Install deps', job: 'test', uses_or_run: 'pnpm install', line: 14 },
          { id: 's2', name: 'Run tests', job: 'test', uses_or_run: 'pnpm test', line: 18 }
        ]
      }
    ],
    env_vars: [
      {
        key: 'DATABASE_URL',
        defined_in_example: true,
        example_files: ['.env.example'],
        defined_in_infra: ['docker-compose.yml'],
        used_in: [{ file: 'src/config/db.ts', line: 11, symbol: 'getDbConfig' }],
        missing_in_example: false
      },
      {
        key: 'JWT_SECRET',
        defined_in_example: false,
        defined_in_infra: ['docker-compose.yml'],
        used_in: [{ file: 'src/auth/jwt.ts', line: 27, symbol: 'signToken' }],
        missing_in_example: true
      }
    ],
    stats: {
      containers: 2,
      pipelines: 1,
      env_vars: 2,
      missing_in_example: 1
    },
    confidence: 'EXTRACTED'
  }
}

describe('InfraView', () => {
  it('hiển thị EmptyStateGuide khi không phát hiện file hạ tầng hay biến môi trường', () => {
    const empty: InfraConfigData = {
      containers: [],
      pipelines: [],
      env_vars: [],
      stats: { containers: 0, pipelines: 0, env_vars: 0, missing_in_example: 0 }
    }
    render(<InfraView projectId="p1" data={empty} onOpenCode={vi.fn()} />)
    expect(
      screen.getByRole('heading', { name: 'Không phát hiện cấu hình Docker, CI/CD hoặc biến môi trường' })
    ).toBeInTheDocument()
    expect(screen.getByText('Dockerfile*')).toBeInTheDocument()
  })

  it('hiển thị 3 phần Container/K8s, CI/CD Pipeline, Env Config (kèm ghi chú bảo mật .env) và lọc missing_in_example', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    render(<InfraView projectId="p1" data={sampleInfra()} onOpenCode={onOpenCode} />)

    // Security note
    expect(screen.getByRole('note')).toHaveTextContent(/không đọc giá trị từ các tệp \.env thật/i)

    // Container section
    const containers = screen.getByRole('region', { name: 'Topology Container & Kubernetes' })
    expect(within(containers).getByText('node:22-alpine')).toBeInTheDocument()
    expect(within(containers).getByText('3000:3000')).toBeInTheDocument()

    // Pipeline section + step click
    const pipelines = screen.getByRole('region', { name: 'CI/CD Pipelines' })
    expect(within(pipelines).getByText('Install deps')).toBeInTheDocument()
    await user.click(within(pipelines).getByRole('button', { name: /Run tests/ }))
    expect(onOpenCode).toHaveBeenCalledWith('.github/workflows/ci.yml', 18)

    // Env table + clickable used_in + missing_in_example toggle
    const envSection = screen.getByRole('region', { name: 'Biến môi trường & Cấu hình' })
    expect(within(envSection).getByText('DATABASE_URL')).toBeInTheDocument()
    expect(within(envSection).getByText('JWT_SECRET')).toBeInTheDocument()
    expect(within(envSection).getByText('missing_in_example')).toBeInTheDocument()

    await user.click(within(envSection).getByRole('button', { name: /src\/auth\/jwt\.ts:27/ }))
    expect(onOpenCode).toHaveBeenCalledWith('src/auth/jwt.ts', 27)

    await user.click(screen.getByRole('button', { name: /Chỉ biến thiếu trong mẫu/ }))
    expect(within(envSection).getByText('JWT_SECRET')).toBeInTheDocument()
    expect(within(envSection).queryByText('DATABASE_URL')).not.toBeInTheDocument()
  })

  it('hỗ trợ Export Markdown/CSV/Mermaid, Hỏi Nex và Ghim vào Báo cáo', async () => {
    const user = userEvent.setup()
    const onExport = vi.fn()
    const onAskNex = vi.fn()
    const onPinReport = vi.fn()
    const infra = sampleInfra()

    render(
      <InfraView
        projectId="p1"
        data={infra}
        onOpenCode={vi.fn()}
        onExport={onExport}
        onAskNex={onAskNex}
        onPinReport={onPinReport}
      />
    )

    await user.click(screen.getByRole('button', { name: 'Xuất' }))
    await user.click(screen.getByRole('menuitem', { name: /Mermaid/ }))
    expect(onExport).toHaveBeenCalledWith('mermaid', infra)

    await user.click(screen.getByRole('button', { name: /Hỏi Nex/ }))
    expect(onAskNex).toHaveBeenCalledWith(expect.objectContaining({ viewId: 'infra' }))

    await user.click(screen.getByRole('button', { name: /Ghim vào Báo cáo/ }))
    expect(onPinReport).toHaveBeenCalledWith(expect.objectContaining({ view_id: 'infra', kind: 'summary' }))

    expect(buildInfraMarkdown(infra)).toContain('JWT_SECRET')
    expect(buildInfraCsv(infra)).toContain('JWT_SECRET,false,true,1,src/auth/jwt.ts:27')
    expect(buildInfraMermaid(infra)).toContain('flowchart LR')
  })
})
