// @vitest-environment jsdom
import type { InfraConfigData } from '@nexgraph/contracts/m2-views'
import { render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { buildInfraCsv, buildInfraMarkdown, buildInfraMermaid, InfraView } from './InfraView'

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
    expect(within(envSection).getByText('Thiếu trong mẫu')).toBeInTheDocument()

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

  it('E05: hiển thị Helm .Values, OCI artifact, env_refs (chỉ tên + Đã ẩn giá trị, không lộ .env), nhảy tới YAML/Dockerfile và báo lỗi IPC', async () => {
    const user = userEvent.setup()
    const onOpenCode = vi.fn()
    const onPinReport = vi.fn().mockRejectedValueOnce(new Error('Ghim hạ tầng thất bại'))

    const infraWithE05: InfraConfigData = {
      ...sampleInfra(),
      oci_artifacts: [
        {
          image: 'ghcr.io/acme/api',
          tag: 'v1.2.3',
          artifact_type: 'application/vnd.oci.image.manifest.v1+json',
          subject: 'sha256:deadbeef',
          build_context: 'services/a',
          workflow_file: '.github/workflows/release.yml',
          workflow_job: 'docker-build',
          namespace: 'prod',
          workload_name: 'api',
          origin: 'ci_workflow'
        }
      ],
      helm_values_links: [
        {
          chart_path: 'charts/api',
          template_file: 'charts/api/templates/deployment.yaml',
          values_file: 'charts/api/values.yaml',
          value_key: '.Values.image.tag',
          resolved_key: 'image.tag',
          line: 19
        }
      ],
      env_refs: [
        {
          key: 'STRIPE_SECRET_KEY',
          source_file: '.github/workflows/release.yml',
          line: 33,
          source_kind: 'ci_workflow',
          defined_in_example: false,
          value_redacted: true
        },
        {
          key: 'LEAKED_DOTENV_ONLY',
          source_file: '.env.production',
          line: 2,
          source_kind: 'env',
          defined_in_example: false,
          value_redacted: true
        }
      ]
    }

    // Giả lập dữ liệu lỗi vô tình mang trường secret value không được phép hiển thị
    ;(infraWithE05.env_vars[0] as unknown as Record<string, unknown>).value = 'SUPER_SECRET_RAW_VALUE'

    render(
      <InfraView
        projectId="p1"
        data={infraWithE05}
        onOpenCode={onOpenCode}
        onPinReport={onPinReport}
      />
    )

    // Không bao giờ hiển thị giá trị .env thô hoặc tệp .env thật
    expect(screen.queryByText('SUPER_SECRET_RAW_VALUE')).not.toBeInTheDocument()
    expect(screen.queryByText('LEAKED_DOTENV_ONLY')).not.toBeInTheDocument()
    expect(screen.getAllByText('Đã ẩn giá trị').length).toBeGreaterThanOrEqual(2)

    // OCI artifact + nhảy tới workflow YAML
    const ociSection = screen.getByRole('region', { name: 'OCI Artifacts & Nguồn build CI' })
    expect(within(ociSection).getByText('ghcr.io/acme/api:v1.2.3')).toBeInTheDocument()
    expect(within(ociSection).getByText('application/vnd.oci.image.manifest.v1+json')).toBeInTheDocument()
    expect(within(ociSection).getByText('sha256:deadbeef')).toBeInTheDocument()
    expect(within(ociSection).getByText('context: services/a')).toBeInTheDocument()
    await user.click(within(ociSection).getByRole('button', { name: /\.github\/workflows\/release\.yml/ }))
    expect(onOpenCode).toHaveBeenCalledWith('.github/workflows/release.yml', 1)

    // Helm .Values + nhảy tới template YAML & values.yaml
    const helmSection = screen.getByRole('region', { name: 'Liên kết Helm .Values' })
    expect(within(helmSection).getByText('.Values.image.tag')).toBeInTheDocument()
    await user.click(within(helmSection).getByRole('button', { name: /deployment\.yaml:19/ }))
    expect(onOpenCode).toHaveBeenCalledWith('charts/api/templates/deployment.yaml', 19)
    await user.click(within(helmSection).getByRole('button', { name: /charts\/api\/values\.yaml/ }))
    expect(onOpenCode).toHaveBeenCalledWith('charts/api/values.yaml', 1)

    // env_refs + nhảy tới file YAML
    const envRefsTable = screen.getByRole('table', { name: 'Tham chiếu biến môi trường chi tiết' })
    expect(within(envRefsTable).getByText('STRIPE_SECRET_KEY')).toBeInTheDocument()
    await user.click(within(envRefsTable).getByRole('button', { name: /release\.yml:33/ }))
    expect(onOpenCode).toHaveBeenCalledWith('.github/workflows/release.yml', 33)

    // Lỗi IPC không bị nuốt
    await user.click(screen.getByRole('button', { name: /Ghim vào Báo cáo/ }))
    expect(await screen.findByRole('alert')).toHaveTextContent('Ghim hạ tầng thất bại')
  })
})
