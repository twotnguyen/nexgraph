import type {
  InfraConfigData,
  InfraContainerItem,
  InfraPipelineItem
} from '@nexgraph/contracts/m2-views'
import type {
  CreatePinnedReportInput,
  CrossLinkEntity,
  CrossLinkTarget,
  ViewEvidenceItem,
  ViewExportFormat,
  ViewSummaryData
} from '@nexgraph/contracts/view-shell'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { formatNumber } from '../../shared/lib/locale'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { CanvasState } from '../../shared/ui/CanvasState'
import { Icon } from '../../shared/ui/icons'
import { ViewShell, breakablePath, type ViewAskContext } from '../../shared/ui/ViewShell'
import './infra-view.css'

interface InfraBridge {
  infra?: {
    get?: (projectId: string) => Promise<InfraConfigData>
  }
  report?: {
    pin?: (projectId: string, input: CreatePinnedReportInput) => Promise<unknown>
  }
}

export interface InfraViewProps {
  projectId: string
  projectName?: string
  revision?: number
  /** Dữ liệu truyền trực tiếp cho unit test hoặc preloaded state. */
  data?: InfraConfigData | null
  /** Bộ nạp tuỳ chọn; mặc định gọi `window.nexgraph.infra.get(projectId)`. */
  loadInfra?: (projectId: string) => Promise<InfraConfigData>
  onOpenCode: (file: string, line?: number, endLine?: number) => void
  onOpenTab?: (tabId: string) => void
  onAskNex?: (context: ViewAskContext) => void
  onAskDraw?: (context: ViewAskContext) => void
  onPinReport?: (item: CreatePinnedReportInput) => void | Promise<void>
  onExport?: (format: ViewExportFormat, data: InfraConfigData) => void | Promise<void>
  onCrossLink?: (target: CrossLinkTarget, entity?: CrossLinkEntity) => void
  onReindex?: () => void
}

const CONTAINER_KIND_LABELS: Record<string, string> = {
  dockerfile: 'Dockerfile',
  compose_service: 'Docker Compose',
  k8s_resource: 'Kubernetes',
  k8s_workload: 'K8s Workload',
  k8s_service: 'K8s Service',
  k8s_ingress: 'K8s Ingress',
  k8s_config: 'K8s ConfigMap'
}

const PROVIDER_LABELS: Record<string, string> = {
  github_actions: 'GitHub Actions',
  gitlab_ci: 'GitLab CI',
  other: 'CI/CD'
}

const SUPPORTED_INFRA_FORMATS = [
  'Dockerfile*',
  'docker-compose*.yml',
  'Kubernetes YAML',
  '.github/workflows/*.yml',
  '.gitlab-ci.yml',
  '.env.example / .env.sample / .env.template'
]

const INFRA_EXPORT_FORMATS: readonly ViewExportFormat[] = ['markdown', 'csv', 'mermaid']

function escapeCsv(val: string | number | boolean | null | undefined): string {
  const s = val == null ? '' : String(val)
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s
}

function safeId(text: string): string {
  const cleaned = text.replace(/[^a-zA-Z0-9_]/g, '_')
  return cleaned || 'node'
}

function escapeMmd(text: string): string {
  return text.replace(/["\r\n]+/g, ' ').trim()
}

/** Sinh Markdown báo cáo Hạ tầng & Cấu hình (chỉ tên biến môi trường, không chứa giá trị bí mật). */
export function buildInfraMarkdown(data: InfraConfigData): string {
  const lines: string[] = [
    `# ${tr('Hạ tầng & Cấu hình')}`,
    '',
    `> ${data.security_note || tr('Chỉ đọc .env.example/.env.sample/.env.template và tên biến môi trường; tuyệt đối không đọc giá trị từ .env thật.')}`,
    ''
  ]
  if (data.containers.length > 0) {
    lines.push('## Container & K8s', '', '| Tên | Loại | Image | Cổng | Phụ thuộc | Tệp |', '| --- | --- | --- | --- | --- | --- |')
    for (const c of data.containers) {
      lines.push(
        `| ${c.name} | ${CONTAINER_KIND_LABELS[c.kind] ?? c.kind} | ${c.image ?? c.base_image ?? '—'} | ${c.ports?.join(', ') || '—'} | ${c.depends_on?.join(', ') || '—'} | \`${c.file}:${c.line ?? 1}\` |`
      )
    }
    lines.push('')
  }
  if (data.pipelines.length > 0) {
    lines.push('## CI/CD Pipelines', '')
    for (const p of data.pipelines) {
      lines.push(`### ${p.name} (${PROVIDER_LABELS[p.provider] ?? p.provider}) — \`${p.file}\``)
      for (const s of p.steps) {
        lines.push(`- ${s.stage ? `[${s.stage}] ` : ''}${s.name}${s.uses_or_run ? ` (\`${s.uses_or_run}\`)` : ''}`)
      }
      lines.push('')
    }
  }
  if (data.env_vars.length > 0) {
    lines.push('## Biến môi trường', '', '| Biến | Trong .env.example | Thiếu trong mẫu | Sử dụng ở |', '| --- | --- | --- | --- |')
    for (const ev of data.env_vars) {
      const used = ev.used_in.map((u) => `\`${u.file}:${u.line}\``).join(', ') || '—'
      lines.push(
        `| \`${ev.key}\` | ${ev.defined_in_example ? 'Có' : 'Không'} | ${ev.missing_in_example ? 'missing_in_example' : 'OK'} | ${used} |`
      )
    }
  }
  return `${lines.join('\n')}\n`
}

function normalizeInfraData(raw: InfraConfigData): InfraConfigData & {
  stats: { containers: number; pipelines: number; env_vars: number; missing_in_example: number }
} {
  const containersCount =
    raw.stats.containers ??
    ((raw.stats.dockerfiles ?? 0) + (raw.stats.compose_services ?? 0) + (raw.stats.k8s_resources ?? 0) ||
      raw.containers.length)
  const pipelinesCount = raw.stats.pipelines ?? raw.stats.ci_pipelines ?? raw.pipelines.length
  const envCount = raw.stats.env_vars ?? raw.stats.env_keys ?? raw.env_vars.length
  const missingCount =
    raw.stats.missing_in_example ??
    raw.stats.missing_example_keys ??
    raw.env_vars.filter((e) => e.missing_in_example).length
  const envVars = raw.env_vars.map((ev) => ({
    ...ev,
    defined_in_infra: ev.defined_in_infra ?? ev.declared_in_infra ?? []
  }))
  return {
    ...raw,
    env_vars: envVars,
    stats: {
      ...raw.stats,
      containers: containersCount,
      pipelines: pipelinesCount,
      env_vars: envCount,
      missing_in_example: missingCount
    }
  }
}

/** Sinh CSV danh sách biến môi trường & trạng thái .env.example. */
export function buildInfraCsv(rawData: InfraConfigData): string {
  const data = normalizeInfraData(rawData)
  const header = ['key', 'defined_in_example', 'missing_in_example', 'used_in_count', 'used_in_locations', 'defined_in_infra']
  const rows = data.env_vars.map((ev) => [
    ev.key,
    ev.defined_in_example,
    ev.missing_in_example,
    ev.used_in.length,
    ev.used_in.map((u) => `${u.file}:${u.line}`).join('; '),
    (ev.defined_in_infra ?? []).join('; ')
  ])
  return `${[header, ...rows].map((row) => row.map(escapeCsv).join(',')).join('\n')}\n`
}

/** Sinh Mermaid topology cho Container/K8s và CI/CD pipeline. */
export function buildInfraMermaid(data: InfraConfigData): string {
  const lines: string[] = ['flowchart LR']
  for (const c of data.containers) {
    const cid = `ctr_${safeId(c.id)}`
    lines.push(`  ${cid}["${escapeMmd(c.name)} (${escapeMmd(CONTAINER_KIND_LABELS[c.kind] ?? c.kind)})"]`)
  }
  const byName = new Map(data.containers.map((c) => [c.name, `ctr_${safeId(c.id)}`]))
  for (const c of data.containers) {
    const cid = `ctr_${safeId(c.id)}`
    for (const dep of c.depends_on ?? []) {
      const targetId = byName.get(dep) ?? `ctr_${safeId(dep)}`
      lines.push(`  ${cid} --> ${targetId}`)
    }
  }
  for (const p of data.pipelines) {
    const pid = `pipe_${safeId(p.id)}`
    lines.push(`  subgraph ${pid}["${escapeMmd(p.name)}"]`)
    let prev: string | null = null
    for (const step of p.steps) {
      const sid = `step_${safeId(p.id)}_${safeId(step.id)}`
      lines.push(`    ${sid}["${escapeMmd(step.name)}"]`)
      if (prev) lines.push(`    ${prev} --> ${sid}`)
      prev = sid
    }
    lines.push('  end')
  }
  return `${lines.join('\n')}\n`
}

function triggerDownload(filename: string, content: string, mime: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

function containerCardSubtitle(c: InfraContainerItem): string {
  const parts: string[] = []
  if (c.image) parts.push(c.image)
  else if (c.base_image) parts.push(`FROM ${c.base_image}`)
  if (c.replicas != null && c.replicas > 0) parts.push(`${c.replicas} replicas`)
  return parts.join(' · ')
}

function pipelineHeaderMeta(p: InfraPipelineItem): string {
  const provider = PROVIDER_LABELS[p.provider] ?? p.provider
  const trig = p.triggers && p.triggers.length > 0 ? p.triggers.join(', ') : null
  return trig ? `${provider} · ${trig}` : provider
}

/**
 * Thẻ Hạ tầng & Cấu hình (M2):
 * 1. Topology Container & K8s (Dockerfile, docker-compose, Kubernetes)
 * 2. Luồng bước CI/CD Pipeline (GitHub Actions, GitLab CI)
 * 3. Bảng biến môi trường (.env.example + vị trí dùng trong code, cảnh báo missing_in_example; không bao giờ đọc .env thật).
 */
export function InfraView({
  projectId,
  projectName,
  revision = 0,
  data: injectedData,
  loadInfra,
  onOpenCode,
  onOpenTab,
  onAskNex,
  onAskDraw,
  onPinReport,
  onExport,
  onCrossLink,
  onReindex
}: InfraViewProps) {
  const [fetchedData, setFetchedData] = useState<InfraConfigData | null>(injectedData ?? null)
  const [loading, setLoading] = useState(injectedData === undefined)
  const [error, setError] = useState<Message | null>(null)
  const [reloadSeq, setReloadSeq] = useState(0)

  const [missingOnly, setMissingOnly] = useState(false)
  const [query, setQuery] = useState('')
  const [pinned, setPinned] = useState(false)
  const [busyAction, setBusyAction] = useState<'export' | 'pin' | null>(null)
  const [notice, setNotice] = useState<Message | null>(null)

  useEffect(() => {
    if (injectedData !== undefined) {
      setFetchedData(injectedData)
      setLoading(false)
      setError(null)
      return
    }
    void revision
    void reloadSeq
    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as InfraBridge | undefined) : undefined
    const loader = loadInfra ?? bridge?.infra?.get
    if (!loader) {
      setLoading(false)
      return
    }
    let alive = true
    setLoading(true)
    setError(null)
    void loader(projectId)
      .then((res) => {
        if (!alive) return
        setFetchedData(res)
        setLoading(false)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setError(errorMsg(err))
        setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [projectId, revision, reloadSeq, injectedData, loadInfra])

  const rawInfraData = injectedData !== undefined ? injectedData : fetchedData
  const infraData = useMemo(() => (rawInfraData ? normalizeInfraData(rawInfraData) : null), [rawInfraData])

  const filteredEnvVars = useMemo(() => {
    if (!infraData) return []
    const needle = query.trim().toLowerCase()
    return infraData.env_vars.filter((ev) => {
      if (missingOnly && !ev.missing_in_example) return false
      if (!needle) return true
      const hay = [
        ev.key,
        ...(ev.example_files ?? []),
        ...(ev.defined_in_infra ?? []),
        ...ev.used_in.map((u) => `${u.file}:${u.line} ${u.symbol ?? ''}`)
      ]
      return hay.some((item) => item.toLowerCase().includes(needle))
    })
  }, [infraData, missingOnly, query])

  const summaryData: ViewSummaryData | undefined = useMemo(() => {
    if (!infraData) return undefined
    const stats = infraData.stats
    return {
      title: tr('Hạ tầng & Cấu hình'),
      description: tr(
        '{containers} container/K8s, {pipelines} pipeline CI/CD và {env} biến môi trường ({missing} thiếu trong .env.example).',
        {
          containers: formatNumber(stats.containers),
          pipelines: formatNumber(stats.pipelines),
          env: formatNumber(stats.env_vars),
          missing: formatNumber(stats.missing_in_example)
        }
      ),
      confidence: infraData.confidence ?? 'EXTRACTED',
      metrics: [
        { id: 'infra_containers', label: tr('Container / K8s'), value: formatNumber(stats.containers), tone: 'blue' },
        { id: 'infra_pipelines', label: tr('Pipeline CI/CD'), value: formatNumber(stats.pipelines), tone: 'teal' },
        { id: 'infra_env', label: tr('Biến môi trường'), value: formatNumber(stats.env_vars), tone: 'violet' },
        {
          id: 'infra_missing_env',
          label: tr('Thiếu trong mẫu'),
          value: formatNumber(stats.missing_in_example),
          tone: stats.missing_in_example > 0 ? 'amber' : 'green'
        }
      ]
    }
  }, [infraData])

  const evidenceItems: ViewEvidenceItem[] = useMemo(() => {
    if (!infraData) return []
    const items: ViewEvidenceItem[] = [...(infraData.evidence ?? [])]
    const seen = new Set(items.map((item) => `${item.file}:${item.line}`))
    for (const c of infraData.containers) {
      const key = `${c.file}:${c.line ?? 1}`
      if (seen.has(key)) continue
      seen.add(key)
      items.push({
        id: `ctr:${c.id}`,
        file: c.file,
        line: c.line ?? 1,
        label: c.name,
        snippet: c.image ?? c.base_image ?? undefined,
        confidence: c.confidence ?? 'EXTRACTED'
      })
    }
    for (const p of infraData.pipelines) {
      const key = `${p.file}:${p.line ?? 1}`
      if (seen.has(key)) continue
      seen.add(key)
      items.push({
        id: `pipe:${p.id}`,
        file: p.file,
        line: p.line ?? 1,
        label: p.name,
        snippet: PROVIDER_LABELS[p.provider] ?? p.provider,
        confidence: p.confidence ?? 'EXTRACTED'
      })
    }
    for (const ev of infraData.env_vars) {
      for (const u of ev.used_in.slice(0, 3)) {
        const key = `${u.file}:${u.line}`
        if (seen.has(key)) continue
        seen.add(key)
        items.push({
          id: `env:${ev.key}:${key}`,
          file: u.file,
          line: u.line,
          label: ev.key,
          snippet: u.symbol ?? undefined,
          confidence: ev.confidence ?? 'EXTRACTED'
        })
      }
    }
    return items
  }, [infraData])

  const handleExport = useCallback(
    async (format: ViewExportFormat) => {
      if (!rawInfraData || !infraData) return
      setBusyAction('export')
      setNotice(null)
      try {
        if (onExport) {
          await onExport(format, rawInfraData)
          setNotice(msg('Đã xuất dữ liệu Hạ tầng ({format}).', { format: format.toUpperCase() }))
          return
        }
        const safeName = (projectName || 'nexgraph-infra').replace(/[^a-zA-Z0-9_-]+/g, '-')
        if (format === 'markdown') {
          triggerDownload(`${safeName}-infra.md`, buildInfraMarkdown(infraData), 'text/markdown;charset=utf-8')
          setNotice(msg('Đã xuất báo cáo Hạ tầng Markdown (.md).'))
        } else if (format === 'csv') {
          triggerDownload(`${safeName}-env-config.csv`, buildInfraCsv(infraData), 'text/csv;charset=utf-8')
          setNotice(msg('Đã xuất bảng biến môi trường CSV (.csv).'))
        } else if (format === 'mermaid') {
          triggerDownload(`${safeName}-infra.mmd`, buildInfraMermaid(infraData), 'text/plain;charset=utf-8')
          setNotice(msg('Đã xuất sơ đồ Mermaid (.mmd).'))
        }
      } finally {
        setBusyAction(null)
      }
    },
    [infraData, onExport, projectName, rawInfraData]
  )

  const handlePin = useCallback(async () => {
    if (!infraData) return
    setBusyAction('pin')
    try {
      const payload: CreatePinnedReportInput = {
        view_id: 'infra',
        title: `${tr('Hạ tầng')}: ${infraData.stats.containers} containers · ${infraData.stats.pipelines} pipelines`,
        kind: 'summary',
        data: {
          stats: infraData.stats,
          missing_env_keys: infraData.env_vars.filter((e) => e.missing_in_example).map((e) => e.key)
        }
      }
      if (onPinReport) {
        await onPinReport(payload)
      } else {
        const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as InfraBridge | undefined) : undefined
        await bridge?.report?.pin?.(projectId, payload)
      }
      setPinned(true)
      setNotice(msg('Đã ghim thông tin Hạ tầng vào Báo cáo.'))
    } finally {
      setBusyAction(null)
    }
  }, [infraData, onPinReport, projectId])

  const handleCrossLink = useCallback(
    (target: CrossLinkTarget, entity?: CrossLinkEntity) => {
      if (onCrossLink) onCrossLink(target, entity)
      else onOpenTab?.(target)
    },
    [onCrossLink, onOpenTab]
  )

  if (loading) {
    return (
      <ViewShell viewId="infra" title={tr('Hạ tầng & Cấu hình')}>
        <CanvasState kind="loading" message={tr('Đang quét cấu hình Docker, CI/CD và biến môi trường…')} />
      </ViewShell>
    )
  }

  if (error) {
    return (
      <ViewShell viewId="infra" title={tr('Hạ tầng & Cấu hình')}>
        <CanvasState kind="error" message={msgText(error)} onRetry={() => setReloadSeq((n) => n + 1)} />
      </ViewShell>
    )
  }

  const isEmpty =
    !infraData ||
    (infraData.containers.length === 0 && infraData.pipelines.length === 0 && infraData.env_vars.length === 0)

  const toolbar = !isEmpty && (
    <div className="infra-toolbar">
      <button
        type="button"
        className="infra-toggle-btn"
        aria-pressed={missingOnly}
        onClick={() => setMissingOnly((v) => !v)}
      >
        {tr('Chỉ biến thiếu trong mẫu')} ({infraData.stats.missing_in_example})
      </button>
      <input
        type="search"
        className="infra-search"
        aria-label={tr('Tìm biến môi trường hoặc tệp sử dụng')}
        placeholder={tr('Tìm tên biến môi trường, tệp…')}
        value={query}
        onChange={(e) => setQuery(e.target.value)}
      />
    </div>
  )

  return (
    <ViewShell
      viewId="infra"
      title={tr('Hạ tầng & Cấu hình')}
      summary={summaryData}
      toolbar={toolbar}
      filters={{ missingOnly, query }}
      entityIds={filteredEnvVars.slice(0, 12).map((e) => e.key)}
      exportFormats={isEmpty ? undefined : INFRA_EXPORT_FORMATS}
      onExport={isEmpty ? undefined : (fmt) => void handleExport(fmt)}
      onAskNex={isEmpty ? undefined : onAskNex}
      onAskDraw={isEmpty ? undefined : onAskDraw}
      onPinReport={isEmpty ? undefined : () => void handlePin()}
      pinned={pinned}
      busyAction={busyAction}
      crossLinkTargets={['graph', 'flows', 'changes', 'history']}
      onCrossLink={onCrossLink || onOpenTab ? handleCrossLink : undefined}
      evidence={evidenceItems}
      onOpenCode={onOpenCode}
      empty={isEmpty}
      emptyGuide={{
        title: tr('Không phát hiện cấu hình Docker, CI/CD hoặc biến môi trường'),
        reason: tr('Dự án chưa có tệp triển khai hoặc tệp biến môi trường mẫu trong phạm vi quét. NexGraph không đọc tệp .env thật chứa bí mật.'),
        supportedItems: infraData?.supported_formats ?? SUPPORTED_INFRA_FORMATS,
        supportedLabel: tr('Định dạng hạ tầng hỗ trợ'),
        actionLabel: onReindex ? tr('Quét lại dự án') : onOpenTab ? tr('Mở Tổng quan') : undefined,
        onAction: onReindex ?? (onOpenTab ? () => onOpenTab('overview') : undefined)
      }}
    >
      {infraData && !isEmpty && (
        <div className="infra-root">
          {notice && (
            <p className="infra-notice" role="status">
              {msgText(notice)}
            </p>
          )}

          <div className="infra-security-banner" role="note">
            <Icon name="shield" size={15} />
            <span>
              {infraData.security_note ||
                tr(
                  'Bảo mật: NexGraph tuyệt đối không đọc giá trị từ các tệp .env thật; chỉ trích xuất tên khóa từ .env.example/.env.sample/.env.template, tệp CI/Container và tham chiếu trong mã.'
                )}
            </span>
          </div>

          {/* Mục 1: Topology Container & Kubernetes */}
          <section className="infra-section" aria-label={tr('Topology Container & Kubernetes')}>
            <header className="infra-section-head">
              <h3 className="infra-section-title">{tr('Topology Container & Kubernetes')}</h3>
              <span className="infra-count">{formatNumber(infraData.containers.length)}</span>
            </header>
            {infraData.containers.length === 0 ? (
              <p className="infra-empty-sub">{tr('Không phát hiện Dockerfile, docker-compose hay Kubernetes manifest.')}</p>
            ) : (
              <div className="infra-card-grid">
                {infraData.containers.map((c) => {
                  const sub = containerCardSubtitle(c)
                  return (
                    <article key={c.id} className="infra-card">
                      <div className="infra-card-head">
                        <strong className="infra-card-title">{c.name}</strong>
                        <span className="infra-kind-badge">{CONTAINER_KIND_LABELS[c.kind] ?? c.kind}</span>
                      </div>
                      {sub && <div className="infra-card-sub">{sub}</div>}
                      {c.ports && c.ports.length > 0 && (
                        <div className="infra-chips">
                          {c.ports.map((port) => (
                            <span key={`${c.id}:port:${port}`} className="infra-chip">
                              {port}
                            </span>
                          ))}
                        </div>
                      )}
                      {c.depends_on && c.depends_on.length > 0 && (
                        <div className="infra-meta-line">
                          <span>{tr('Phụ thuộc')}: </span>
                          {c.depends_on.join(', ')}
                        </div>
                      )}
                      {c.env_keys && c.env_keys.length > 0 && (
                        <div className="infra-chips">
                          {c.env_keys.map((k) => (
                            <span key={`${c.id}:env:${k}`} className="infra-chip is-env">
                              {k}
                            </span>
                          ))}
                        </div>
                      )}
                      <button
                        type="button"
                        className="infra-link-btn"
                        onClick={() => onOpenCode(c.file, c.line ?? 1)}
                      >
                        {breakablePath(c.file)}:{c.line ?? 1}
                      </button>
                    </article>
                  )
                })}
              </div>
            )}
          </section>

          {/* Mục 2: Luồng bước CI/CD Pipeline */}
          <section className="infra-section" aria-label={tr('CI/CD Pipelines')}>
            <header className="infra-section-head">
              <h3 className="infra-section-title">{tr('Luồng bước CI/CD Pipeline')}</h3>
              <span className="infra-count">{formatNumber(infraData.pipelines.length)}</span>
            </header>
            {infraData.pipelines.length === 0 ? (
              <p className="infra-empty-sub">{tr('Không phát hiện cấu hình GitHub Actions hoặc GitLab CI.')}</p>
            ) : (
              <div className="infra-pipeline-list">
                {infraData.pipelines.map((p) => (
                  <article key={p.id} className="infra-pipeline-card">
                    <div className="infra-pipeline-head">
                      <div className="infra-pipeline-title-wrap">
                        <strong className="infra-card-title">{p.name}</strong>
                        <span className="infra-provider-badge">{pipelineHeaderMeta(p)}</span>
                      </div>
                      <button
                        type="button"
                        className="infra-link-btn"
                        onClick={() => onOpenCode(p.file, p.line ?? 1)}
                      >
                        {breakablePath(p.file)}:{p.line ?? 1}
                      </button>
                    </div>
                    <ol className="infra-step-flow">
                      {p.steps.map((step, idx) => (
                        <li key={step.id} className="infra-step-item">
                          <button
                            type="button"
                            className="infra-step-btn"
                            onClick={() => onOpenCode(p.file, step.line ?? p.line ?? 1)}
                          >
                            <span className="infra-step-num">{idx + 1}</span>
                            <span className="infra-step-body">
                              <span className="infra-step-name">{step.name}</span>
                              {(step.stage || step.job || step.uses_or_run) && (
                                <span className="infra-step-meta">
                                  {[step.stage || step.job, step.uses_or_run].filter(Boolean).join(' · ')}
                                </span>
                              )}
                            </span>
                          </button>
                        </li>
                      ))}
                    </ol>
                  </article>
                ))}
              </div>
            )}
          </section>

          {/* Mục 3: Bảng biến môi trường */}
          <section className="infra-section" aria-label={tr('Biến môi trường & Cấu hình')}>
            <header className="infra-section-head">
              <h3 className="infra-section-title">{tr('Bảng biến môi trường')}</h3>
              <span className="infra-count">{formatNumber(filteredEnvVars.length)}</span>
            </header>
            {filteredEnvVars.length === 0 ? (
              <p className="infra-empty-sub">{tr('Không có biến môi trường nào khớp bộ lọc.')}</p>
            ) : (
              <div className="infra-table-wrap">
                <table className="infra-table">
                  <thead>
                    <tr>
                      <th>{tr('Khóa biến (Key)')}</th>
                      <th>.env.example</th>
                      <th>{tr('Trạng thái mẫu')}</th>
                      <th>{tr('Sử dụng trong mã nguồn (used_in)')}</th>
                      <th>{tr('Khai báo ở CI / Container')}</th>
                    </tr>
                  </thead>
                  <tbody>
                    {filteredEnvVars.map((ev) => (
                      <tr key={ev.key} className={ev.missing_in_example ? 'is-missing' : undefined}>
                        <td>
                          <code className="infra-env-key">{ev.key}</code>
                        </td>
                        <td>
                          {ev.defined_in_example ? (
                            <span className="infra-status-badge is-ok">{tr('Có trong mẫu')}</span>
                          ) : (
                            <span className="infra-status-badge is-muted">{tr('Không có')}</span>
                          )}
                        </td>
                        <td>
                          {ev.missing_in_example ? (
                            <span className="infra-status-badge is-warn">missing_in_example</span>
                          ) : (
                            <span className="infra-status-badge is-ok">{tr('Đủ')}</span>
                          )}
                        </td>
                        <td>
                          {ev.used_in.length === 0 ? (
                            <span className="infra-muted">—</span>
                          ) : (
                            <ul className="infra-used-list">
                              {ev.used_in.map((u) => (
                                <li key={`${ev.key}:${u.file}:${u.line}`}>
                                  <button
                                    type="button"
                                    className="infra-link-btn"
                                    onClick={() => onOpenCode(u.file, u.line)}
                                  >
                                    {breakablePath(u.file)}:{u.line}
                                  </button>
                                  {u.symbol && <span className="infra-used-sym"> ({u.symbol})</span>}
                                </li>
                              ))}
                            </ul>
                          )}
                        </td>
                        <td>
                          {ev.defined_in_infra && ev.defined_in_infra.length > 0 ? (
                            <div className="infra-chips">
                              {ev.defined_in_infra.map((loc) => (
                                <span key={`${ev.key}:infra:${loc}`} className="infra-chip">
                                  {loc}
                                </span>
                              ))}
                            </div>
                          ) : (
                            <span className="infra-muted">—</span>
                          )}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}
          </section>
        </div>
      )}
    </ViewShell>
  )
}
