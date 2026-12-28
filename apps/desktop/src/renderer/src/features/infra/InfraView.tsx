import type {
  InfraConfigData,
  InfraContainerItem,
  InfraPipelineItem
} from '@nexgraph/contracts/m2-views'
import type { EnvVarRef, HelmValuesLink, OciArtifactRef } from '@nexgraph/contracts/m3-analysis'
import type { ReleaseManifestEntry, ReleaseManifestPayload } from '@nexgraph/contracts/m5-extensions'
import type {
  CreatePinnedReportInput,
  CrossLinkEntity,
  CrossLinkTarget,
  ViewEvidenceItem,
  ViewExportFormat,
  ViewSummaryData
} from '@nexgraph/contracts/view-shell'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../shared/lib/escapeStack'
import { formatNumber, getLocale } from '../../shared/lib/locale'
import { type Message, msg, msgText } from '../../shared/lib/messages'
import { useViewShortcuts } from '../../shared/lib/viewShortcuts'
import { CanvasState } from '../../shared/ui/CanvasState'
import { Icon } from '../../shared/ui/icons'
import { breakablePath, type ViewAskContext, ViewShell } from '../../shared/ui/ViewShell'
import './infra-view.css'

type InfraConfigDataWithRelease = InfraConfigData & {
  release_manifest?: ReleaseManifestPayload | null
}

interface InfraBridge {
  infra?: {
    get?: (projectId: string, lang?: 'vi' | 'en') => Promise<InfraConfigDataWithRelease>
    releaseManifest?: (projectId: string) => Promise<ReleaseManifestPayload | null>
  }
  stack?: {
    releaseManifest?: (projectId: string) => Promise<ReleaseManifestPayload | null>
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
  data?: InfraConfigDataWithRelease | null
  /** Metadata bản phát hành truyền trực tiếp hoặc liên kết chế độ đọc (G047 E09). */
  releaseManifest?: ReleaseManifestPayload | null
  /** Bộ nạp tuỳ chọn; mặc định gọi `window.nexgraph.infra.get(projectId)`. */
  loadInfra?: (projectId: string) => Promise<InfraConfigDataWithRelease>
  /** Bộ nạp tuỳ chọn metadata bản phát hành chỉ đọc (G047 E09). */
  loadReleaseManifest?: (projectId: string) => Promise<ReleaseManifestPayload | null>
  onOpenCode: (file: string, line?: number, endLine?: number) => void
  onOpenTab?: (tabId: string) => void
  onAskNex?: (context: ViewAskContext) => void
  onAskDraw?: (context: ViewAskContext) => void
  onPinReport?: (item: CreatePinnedReportInput) => void | Promise<void>
  onExport?: (format: ViewExportFormat, data: InfraConfigData) => void | Promise<void>
  onCrossLink?: (target: CrossLinkTarget, entity?: CrossLinkEntity) => void
  onReindex?: () => void
}

const RELEASE_FORMAT_LABELS: Record<ReleaseManifestEntry['format'], string> = {
  oci: 'OCI',
  gradle: 'Gradle',
  cargo: 'Cargo',
  python_wheel: 'Python Wheel',
  package_json: 'package.json',
  source_map: 'Source Map',
  asar: 'ASAR'
}

const RELEASE_STATUS_META: Record<
  ReleaseManifestEntry['status'],
  { label: string; badgeClass: string }
> = {
  mapped: { label: 'Đã ánh xạ nguồn', badgeClass: 'is-ok' },
  unmapped: { label: 'Chưa có source map', badgeClass: 'is-warn' },
  declared_only: { label: 'Chỉ khai báo', badgeClass: 'is-muted' },
  unreadable: { label: 'Không đọc được', badgeClass: 'is-warn' },
  exceeds_limit: { label: 'Vượt trần dung lượng', badgeClass: 'is-warn' }
}

function isSafeInfraSourcePath(filePath: string): boolean {
  if (!filePath || filePath.startsWith('/') || filePath.startsWith('\\') || /^[a-zA-Z]:/.test(filePath)) {
    return false
  }
  return !filePath.replace(/\\/g, '/').split('/').some((seg) => seg === '..')
}

function infraReleaseEntryKey(entry: ReleaseManifestEntry, seen: Map<string, number>): string {
  const base = `${entry.bundle_path}::${entry.format}::${entry.package_name ?? ''}`
  const count = seen.get(base) ?? 0
  seen.set(base, count + 1)
  return count === 0 ? base : `${base}#${count}`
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
  'Helm (Chart.yaml / values.yaml)',
  'OCI Artifacts',
  '.github/workflows/*.yml',
  '.gitlab-ci.yml',
  '.env.example / .env.sample / .env.template'
]

const OCI_ORIGIN_LABELS: Record<OciArtifactRef['origin'], string> = {
  manifest: 'Manifest',
  ci_workflow: 'CI Workflow',
  inferred: 'Suy luận'
}

function isRawDotEnvFile(sourceFile: string): boolean {
  const base = sourceFile.split(/[\\/]/).pop()?.toLowerCase() ?? ''
  if (!base.startsWith('.env')) return false
  return base !== '.env.example' && base !== '.env.sample' && base !== '.env.template'
}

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
  const mdCell = (value: string) => value.replace(/\|/g, '\\|')
  if (data.oci_artifacts && data.oci_artifacts.length > 0) {
    lines.push('## OCI Artifacts', '', '| Image | Tag | Context | Namespace | Workflow |', '| --- | --- | --- | --- | --- |')
    for (const art of data.oci_artifacts) {
      lines.push(
        `| \`${mdCell(art.image)}\` | ${mdCell(art.tag ?? '—')} | ${mdCell(art.build_context ?? '—')} | ${mdCell(art.namespace ?? '—')} | ${art.workflow_file ? `\`${mdCell(art.workflow_file)}\`` : '—'} |`
      )
    }
    lines.push('')
  }
  if (data.helm_values_links && data.helm_values_links.length > 0) {
    lines.push('## Helm .Values', '', '| Key | Template | Values | Chart |', '| --- | --- | --- | --- |')
    for (const link of data.helm_values_links) {
      lines.push(
        `| \`${mdCell(link.value_key)}\` | \`${mdCell(link.template_file)}:${link.line ?? 1}\` | \`${mdCell(link.values_file)}\` | \`${mdCell(link.chart_path)}\` |`
      )
    }
    lines.push('')
  }
  if (data.env_vars.length > 0) {
    lines.push('## Biến môi trường', '', '| Biến | Giá trị | Trong .env.example | Thiếu trong mẫu | Sử dụng ở |', '| --- | --- | --- | --- | --- |')
    for (const ev of data.env_vars) {
      const used = ev.used_in.map((u) => `\`${mdCell(u.file)}:${u.line}\``).join(', ') || '—'
      lines.push(
        `| \`${mdCell(ev.key)}\` | Đã ẩn giá trị | ${ev.defined_in_example ? 'Có' : 'Không'} | ${ev.missing_in_example ? 'missing_in_example' : 'OK'} | ${used} |`
      )
    }
  }
  return `${lines.join('\n')}\n`
}

function normalizeInfraData(raw: InfraConfigData): InfraConfigData & {
  env_refs: EnvVarRef[]
  helm_values_links: HelmValuesLink[]
  oci_artifacts: OciArtifactRef[]
  stats: { containers: number; pipelines: number; env_vars: number; missing_in_example: number }
} {
  const containersCount =
    raw.stats.containers ??
    ((raw.stats.dockerfiles ?? 0) + (raw.stats.compose_services ?? 0) + (raw.stats.k8s_resources ?? 0) ||
      raw.containers.length)
  const pipelinesCount = raw.stats.pipelines ?? raw.stats.ci_pipelines ?? raw.pipelines.length
  const envVars = raw.env_vars.map((ev) => ({
    key: ev.key,
    defined_in_example: Boolean(ev.defined_in_example),
    example_files: ev.example_files,
    defined_in_infra: ev.defined_in_infra ?? ev.declared_in_infra ?? [],
    used_in: Array.isArray(ev.used_in) ? ev.used_in : [],
    missing_in_example: Boolean(ev.missing_in_example),
    confidence: ev.confidence
  }))
  const envRefs: EnvVarRef[] = (raw.env_refs ?? [])
    .filter((ref) => ref && typeof ref.source_file === 'string' && !isRawDotEnvFile(ref.source_file))
    .map((ref) => ({
      key: String(ref.key ?? ''),
      source_file: String(ref.source_file ?? ''),
      line: typeof ref.line === 'number' ? ref.line : null,
      source_kind: String(ref.source_kind ?? 'code'),
      defined_in_example: Boolean(ref.defined_in_example),
      value_redacted: true as const
    }))
  const helmLinks: HelmValuesLink[] = Array.isArray(raw.helm_values_links) ? raw.helm_values_links : []
  const ociArtifacts: OciArtifactRef[] = Array.isArray(raw.oci_artifacts) ? raw.oci_artifacts : []

  const envCount =
    raw.stats.env_vars ??
    raw.stats.env_keys ??
    (envVars.length > 0 ? envVars.length : new Set(envRefs.map((r) => r.key)).size)
  const missingCount =
    raw.stats.missing_in_example ??
    raw.stats.missing_example_keys ??
    envVars.filter((e) => e.missing_in_example).length

  return {
    ...raw,
    env_vars: envVars,
    env_refs: envRefs,
    helm_values_links: helmLinks,
    oci_artifacts: ociArtifacts,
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
  releaseManifest: injectedReleaseManifest,
  loadInfra,
  loadReleaseManifest,
  onOpenCode,
  onOpenTab,
  onAskNex,
  onAskDraw,
  onPinReport,
  onExport,
  onCrossLink,
  onReindex
}: InfraViewProps) {
  const [fetchedData, setFetchedData] = useState<InfraConfigDataWithRelease | null>(injectedData ?? null)
  const [loading, setLoading] = useState(injectedData === undefined)
  const [error, setError] = useState<Message | null>(null)
  const [reloadSeq, setReloadSeq] = useState(0)

  const [missingOnly, setMissingOnly] = useState(false)
  const [releaseModeOpen, setReleaseModeOpen] = useState(Boolean(injectedReleaseManifest))
  const [fetchedRelease, setFetchedRelease] = useState<ReleaseManifestPayload | null>(
    injectedReleaseManifest ?? null
  )
  const [releaseLoading, setReleaseLoading] = useState(false)
  const [releaseError, setReleaseError] = useState<Message | null>(null)
  const [query, setQuery] = useState('')
  const [pinned, setPinned] = useState(false)
  const [busyAction, setBusyAction] = useState<'export' | 'pin' | null>(null)
  const [notice, setNotice] = useState<Message | null>(null)
  const [actionError, setActionError] = useState<Message | null>(null)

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
    const call = loadInfra ? loadInfra(projectId) : loader(projectId, getLocale())
    void call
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
  const embeddedRelease = rawInfraData?.release_manifest ?? null
  const activeReleaseManifest =
    injectedReleaseManifest !== undefined
      ? injectedReleaseManifest
      : (embeddedRelease ?? fetchedRelease)

  useEffect(() => {
    if (injectedReleaseManifest !== undefined) {
      setFetchedRelease(injectedReleaseManifest)
      setReleaseLoading(false)
      setReleaseError(null)
      if (injectedReleaseManifest) setReleaseModeOpen(true)
      return
    }
    if (embeddedRelease) {
      setReleaseModeOpen(true)
      return
    }
    if (!releaseModeOpen) return

    const bridge = typeof window !== 'undefined' ? (window.nexgraph as unknown as InfraBridge | undefined) : undefined
    const loader =
      loadReleaseManifest ?? bridge?.infra?.releaseManifest ?? bridge?.stack?.releaseManifest
    if (!loader) {
      setReleaseLoading(false)
      return
    }

    let alive = true
    setReleaseLoading(true)
    setReleaseError(null)
    void loader(projectId)
      .then((res) => {
        if (!alive) return
        setFetchedRelease(res ?? null)
        setReleaseLoading(false)
      })
      .catch((err: unknown) => {
        if (!alive) return
        setReleaseError(errorMsg(err))
        setReleaseLoading(false)
      })
    return () => {
      alive = false
    }
  }, [projectId, releaseModeOpen, injectedReleaseManifest, embeddedRelease, loadReleaseManifest])

  const filteredReleaseEntries = useMemo(() => {
    if (!activeReleaseManifest) return []
    const needle = query.trim().toLowerCase()
    if (!needle) return activeReleaseManifest.entries
    return activeReleaseManifest.entries.filter((entry) =>
      [
        entry.bundle_path,
        entry.format,
        entry.package_name ?? '',
        entry.version ?? '',
        entry.status,
        entry.warning ?? '',
        ...entry.source_files
      ].some((v) => v.toLowerCase().includes(needle))
    )
  }, [activeReleaseManifest, query])

  const filteredContainers = useMemo(() => {
    if (!infraData) return []
    const needle = query.trim().toLowerCase()
    if (!needle) return infraData.containers
    return infraData.containers.filter((c) =>
      [c.name, c.kind, c.image ?? '', c.base_image ?? '', c.file, ...(c.ports ?? []), ...(c.env_keys ?? [])].some((v) =>
        v.toLowerCase().includes(needle)
      )
    )
  }, [infraData, query])

  const filteredPipelines = useMemo(() => {
    if (!infraData) return []
    const needle = query.trim().toLowerCase()
    if (!needle) return infraData.pipelines
    return infraData.pipelines.filter((p) =>
      [p.name, p.provider, p.file, ...p.steps.map((s) => `${s.name} ${s.job ?? ''} ${s.stage ?? ''} ${s.uses_or_run ?? ''}`)].some(
        (v) => v.toLowerCase().includes(needle)
      )
    )
  }, [infraData, query])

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

  const filteredEnvRefs = useMemo(() => {
    if (!infraData) return []
    const needle = query.trim().toLowerCase()
    return infraData.env_refs.filter((ref) => {
      if (missingOnly && ref.defined_in_example) return false
      if (!needle) return true
      return [ref.key, ref.source_file, ref.source_kind].some((item) => item.toLowerCase().includes(needle))
    })
  }, [infraData, missingOnly, query])

  const filteredHelmLinks = useMemo(() => {
    if (!infraData) return []
    const needle = query.trim().toLowerCase()
    if (!needle) return infraData.helm_values_links
    return infraData.helm_values_links.filter((link) =>
      [link.chart_path, link.template_file, link.values_file, link.value_key, link.resolved_key ?? ''].some((item) =>
        item.toLowerCase().includes(needle)
      )
    )
  }, [infraData, query])

  const filteredOciArtifacts = useMemo(() => {
    if (!infraData) return []
    const needle = query.trim().toLowerCase()
    if (!needle) return infraData.oci_artifacts
    return infraData.oci_artifacts.filter((art) =>
      [
        art.image,
        art.tag ?? '',
        art.digest ?? '',
        art.artifact_type ?? '',
        art.subject ?? '',
        art.build_context ?? '',
        art.workflow_file ?? '',
        art.workflow_job ?? '',
        art.namespace ?? '',
        art.workload_name ?? ''
      ].some((item) => item.toLowerCase().includes(needle))
    )
  }, [infraData, query])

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
    for (const link of infraData.helm_values_links) {
      const key = `${link.template_file}:${link.line ?? 1}`
      if (seen.has(key)) continue
      seen.add(key)
      items.push({
        id: `helm:${link.template_file}:${link.value_key}`,
        file: link.template_file,
        line: link.line ?? 1,
        label: link.value_key,
        snippet: link.values_file,
        confidence: 'EXTRACTED'
      })
    }
    for (const art of infraData.oci_artifacts) {
      if (!art.workflow_file) continue
      const key = `${art.workflow_file}:1`
      if (seen.has(key)) continue
      seen.add(key)
      items.push({
        id: `oci:${art.image}:${art.tag ?? ''}`,
        file: art.workflow_file,
        line: 1,
        label: art.tag ? `${art.image}:${art.tag}` : art.image,
        snippet: art.build_context ?? undefined,
        confidence: art.origin === 'inferred' ? 'INFERRED' : 'EXTRACTED'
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
    for (const relEntry of activeReleaseManifest?.entries ?? []) {
      for (const src of relEntry.source_files.slice(0, 2)) {
        if (!isSafeInfraSourcePath(src)) continue
        const key = `${src}:1`
        if (seen.has(key)) continue
        seen.add(key)
        items.push({
          id: `release:${relEntry.bundle_path}:${src}`,
          file: src,
          line: 1,
          label: `${relEntry.bundle_path} (${relEntry.format})`,
          snippet: relEntry.package_name ?? undefined,
          confidence: relEntry.status === 'mapped' ? 'EXTRACTED' : 'INFERRED'
        })
      }
    }
    return items
  }, [infraData, activeReleaseManifest])

  const handleExport = useCallback(
    async (format: ViewExportFormat) => {
      if (!rawInfraData || !infraData) return
      setBusyAction('export')
      setNotice(null)
      setActionError(null)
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
      } catch (err: unknown) {
        setNotice(null)
        setActionError(errorMsg(err))
      } finally {
        setBusyAction(null)
      }
    },
    [infraData, onExport, projectName, rawInfraData]
  )

  const handlePin = useCallback(async () => {
    if (!infraData) return
    setBusyAction('pin')
    setActionError(null)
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
    } catch (err: unknown) {
      setNotice(null)
      setActionError(errorMsg(err))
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

  const rootRef = useRef<HTMLDivElement | null>(null)
  const searchInputRef = useRef<HTMLInputElement | null>(null)

  useEscapeLayer(ESCAPE_PRIORITY.OVERLAY, releaseModeOpen, () => setReleaseModeOpen(false))

  useViewShortcuts(rootRef, {
    enabled: !loading && !error,
    scopeLabel: 'Hạ tầng & Cấu hình',
    onLocalSearch: () => {
      searchInputRef.current?.focus()
      searchInputRef.current?.select()
    },
    onToggleAnomaly: () => setMissingOnly((v) => !v),
    onToggleInspector: () => setReleaseModeOpen((v) => !v)
  })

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

  const hasReleaseEntries = Boolean(activeReleaseManifest && activeReleaseManifest.entries.length > 0)
  const isEmpty =
    !infraData ||
    (infraData.containers.length === 0 &&
      infraData.pipelines.length === 0 &&
      infraData.env_vars.length === 0 &&
      infraData.env_refs.length === 0 &&
      infraData.helm_values_links.length === 0 &&
      infraData.oci_artifacts.length === 0 &&
      !hasReleaseEntries)

  const toolbar = (
    <div className="infra-toolbar" style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
      {!isEmpty && infraData && (
        <button
          type="button"
          className="infra-toggle-btn"
          aria-pressed={missingOnly}
          onClick={() => setMissingOnly((v) => !v)}
        >
          {tr('Chỉ biến thiếu trong mẫu')} ({infraData.stats.missing_in_example})
        </button>
      )}
      <button
        type="button"
        className="infra-toggle-btn"
        aria-pressed={releaseModeOpen}
        onClick={() => setReleaseModeOpen((v) => !v)}
      >
        {tr('Bản phát hành (Release Metadata)')}
        {activeReleaseManifest ? ` (${formatNumber(activeReleaseManifest.entries.length)})` : ''}
      </button>
      {!isEmpty && (
        <input
          ref={searchInputRef}
          type="search"
          className="infra-search"
          aria-label={tr('Tìm biến môi trường hoặc tệp sử dụng')}
          placeholder={tr('Tìm container, pipeline, biến môi trường, tệp…')}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
      )}
    </div>
  )

  return (
    <div
      ref={rootRef}
      tabIndex={-1}
      style={{ display: 'flex', flexDirection: 'column', width: '100%', height: '100%', minWidth: 0, minHeight: 0, flex: 1 }}
    >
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
          {actionError && (
            <p
              className="infra-notice"
              role="alert"
              style={{ borderColor: 'var(--color-error-red)', color: 'var(--color-error-red)' }}
            >
              {msgText(actionError)}
            </p>
          )}
          {notice && (
            <p className="infra-notice" role="status">
              {msgText(notice)}
            </p>
          )}

          <div className="infra-security-banner" role="note">
            <Icon name="shield" size={15} />
            <span>
              {infraData.security_note && !/^Secret values and dotenv files are never read/i.test(infraData.security_note.trim())
                ? infraData.security_note
                : tr(
                    'Bảo mật: NexGraph tuyệt đối không đọc giá trị từ các tệp .env thật; chỉ trích xuất tên khóa từ .env.example/.env.sample/.env.template, tệp CI/Container và tham chiếu trong mã.'
                  )}
            </span>
          </div>

          {/* Mục 1: Topology Container & Kubernetes */}
          <section className="infra-section" aria-label={tr('Topology Container & Kubernetes')}>
            <header className="infra-section-head">
              <h3 className="infra-section-title">{tr('Topology Container & Kubernetes')}</h3>
              <span className="infra-count">{formatNumber(filteredContainers.length)}</span>
            </header>
            {filteredContainers.length === 0 ? (
              <p className="infra-empty-sub">
                {infraData.containers.length === 0
                  ? tr('Không phát hiện Dockerfile, docker-compose hay Kubernetes manifest.')
                  : tr('Không có container hoặc K8s workload nào khớp bộ lọc.')}
              </p>
            ) : (
              <div className="infra-card-grid">
                {filteredContainers.map((c) => {
                  const sub = containerCardSubtitle(c)
                  return (
                    <article key={c.id} className="infra-card">
                      <div className="infra-card-head" style={{ flexWrap: 'wrap' }}>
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
              <span className="infra-count">{formatNumber(filteredPipelines.length)}</span>
            </header>
            {filteredPipelines.length === 0 ? (
              <p className="infra-empty-sub">
                {infraData.pipelines.length === 0
                  ? tr('Không phát hiện cấu hình GitHub Actions hoặc GitLab CI.')
                  : tr('Không có pipeline CI/CD nào khớp bộ lọc.')}
              </p>
            ) : (
              <div className="infra-pipeline-list">
                {filteredPipelines.map((p) => (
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

          {/* Mục 3: OCI Artifacts & Nguồn build CI (E05) */}
          {infraData.oci_artifacts.length > 0 && (
            <section className="infra-section" aria-label={tr('OCI Artifacts & Nguồn build CI')}>
              <header className="infra-section-head">
                <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                  <h3 className="infra-section-title">{tr('OCI Artifacts & Nguồn build CI')}</h3>
                  <span className="infra-count">{formatNumber(filteredOciArtifacts.length)}</span>
                </div>
                {onOpenTab && (
                  <button
                    type="button"
                    className="infra-link-btn"
                    onClick={() => onOpenTab('stack')}
                  >
                    {tr('Đối chiếu bản phát hành (Tech Stack) →')}
                  </button>
                )}
              </header>
              {filteredOciArtifacts.length === 0 ? (
                <p className="infra-empty-sub">{tr('Không có OCI artifact nào khớp bộ lọc.')}</p>
              ) : (
                <div className="infra-card-grid">
                  {filteredOciArtifacts.map((art, idx) => {
                    const imageTag = art.tag ? `${art.image}:${art.tag}` : art.image
                    return (
                      <article
                        key={`${art.image}:${art.tag ?? ''}:${art.namespace ?? ''}:${art.workflow_file ?? idx}`}
                        className="infra-card"
                      >
                        <div className="infra-card-head" style={{ flexWrap: 'wrap' }}>
                          <strong className="infra-card-title">{imageTag}</strong>
                          <span className="infra-kind-badge">{tr(OCI_ORIGIN_LABELS[art.origin] ?? art.origin)}</span>
                        </div>
                        <div className="infra-chips">
                          {art.namespace && <span className="infra-chip">ns:{art.namespace}</span>}
                          {art.workload_name && <span className="infra-chip">{art.workload_name}</span>}
                          {art.build_context && <span className="infra-chip">context: {art.build_context}</span>}
                          {art.workflow_job && <span className="infra-chip">job: {art.workflow_job}</span>}
                        </div>
                        {art.artifact_type && (
                          <div className="infra-card-sub">
                            <span>artifactType: </span>
                            <code>{art.artifact_type}</code>
                          </div>
                        )}
                        {art.subject && (
                          <div className="infra-card-sub">
                            <span>subject: </span>
                            <code>{art.subject}</code>
                          </div>
                        )}
                        {art.digest && (
                          <div className="infra-card-sub">
                            <span>digest: </span>
                            <code>{art.digest}</code>
                          </div>
                        )}
                        {art.workflow_file && (
                          <button
                            type="button"
                            className="infra-link-btn"
                            onClick={() => onOpenCode(art.workflow_file as string, 1)}
                          >
                            {breakablePath(art.workflow_file)}
                          </button>
                        )}
                      </article>
                    )
                  })}
                </div>
              )}
            </section>
          )}

          {/* Mục 3b: Chế độ đọc metadata bản phát hành (G047 E09 — chia sẻ DTO 1 chiều qua contracts) */}
          {(releaseModeOpen || hasReleaseEntries || releaseError !== null) && (() => {
            const releaseKeyCounts = new Map<string, number>()
            return (
              <section
                className="infra-section"
                aria-label={tr('Bản phát hành & Thành phần Build (Chỉ đọc)')}
              >
                <header className="infra-section-head" style={{ flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                    <h3 className="infra-section-title">
                      {tr('Bản phát hành & Thành phần Build (Chỉ đọc)')}
                    </h3>
                    {activeReleaseManifest && (
                      <span className="infra-count">
                        {formatNumber(filteredReleaseEntries.length)}
                      </span>
                    )}
                    {(!activeReleaseManifest || activeReleaseManifest.redacted_sources_content === true) && (
                      <span className="infra-status-badge is-ok">
                        {tr('Đã che sourcesContent')}
                      </span>
                    )}
                  </div>
                  <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 8 }}>
                    {onOpenTab && (
                      <button
                        type="button"
                        className="infra-toggle-btn"
                        onClick={() => onOpenTab('stack')}
                      >
                        {tr('Mở trong Tech Stack › Bản phát hành')}
                      </button>
                    )}
                    {onAskNex && (
                      <button
                        type="button"
                        className="infra-toggle-btn"
                        onClick={() =>
                          onAskNex({
                            viewId: 'infra',
                            title: tr('Bản phát hành & Hạ tầng'),
                            summary: activeReleaseManifest
                              ? `Hạ tầng › Bản phát hành có ${activeReleaseManifest.entries.length} thành phần (${activeReleaseManifest.unmapped_count} chưa có source map, ${activeReleaseManifest.unreadable_count} bị chặn/vượt trần). Thành phần nào chưa đối chiếu được với nguồn?`
                              : 'Kiểm tra đối chiếu gói phát hành với mã nguồn từ Hạ tầng.',
                            filters: { releaseModeOpen: true }
                          })
                        }
                      >
                        {tr('Hỏi Nex')}
                      </button>
                    )}
                  </div>
                </header>

                {releaseError && (
                  <p
                    className="infra-notice"
                    role="alert"
                    style={{
                      borderColor: 'var(--color-error-red)',
                      background: 'var(--error-soft)',
                      color: 'var(--color-error-red)'
                    }}
                  >
                    {msgText(releaseError)}
                  </p>
                )}

                {releaseLoading ? (
                  <p className="infra-empty-sub">{tr('Đang đọc metadata bản phát hành chỉ-đọc…')}</p>
                ) : !activeReleaseManifest || activeReleaseManifest.entries.length === 0 ? (
                  <p className="infra-empty-sub">
                    {tr(
                      'Chưa nạp gói bản phát hành nào. Mở Tech Stack › Bản phát hành để chọn hoặc đọc tĩnh header ASAR, Python Wheel, Source Map, OCI/Gradle/Cargo.'
                    )}
                  </p>
                ) : (
                  <>
                    <div className="infra-chips">
                      {activeReleaseManifest.revision && (
                        <span className="infra-chip">rev:{activeReleaseManifest.revision}</span>
                      )}
                      <span className="infra-chip">
                        {tr('Chưa đối chiếu')}: {formatNumber(activeReleaseManifest.unmapped_count)}
                      </span>
                      <span className="infra-chip">
                        {tr('Không đọc được / Vượt trần')}: {formatNumber(activeReleaseManifest.unreadable_count)}
                      </span>
                      {activeReleaseManifest.cancelled && (
                        <span className="infra-status-badge is-warn">{tr('Đã hủy đọc gói')}</span>
                      )}
                    </div>

                    {filteredReleaseEntries.length === 0 ? (
                      <p className="infra-empty-sub">{tr('Không có thành phần bản phát hành nào khớp bộ lọc.')}</p>
                    ) : (
                      <div className="infra-table-wrap">
                        <table className="infra-table">
                          <thead>
                            <tr>
                              <th>{tr('Đường dẫn gói')}</th>
                              <th>{tr('Định dạng')}</th>
                              <th>{tr('Gói / Phiên bản')}</th>
                              <th>{tr('Trạng thái')}</th>
                              <th>{tr('Mã nguồn & Cảnh báo')}</th>
                            </tr>
                          </thead>
                          <tbody>
                            {filteredReleaseEntries.map((entry) => {
                              const stMeta = RELEASE_STATUS_META[entry.status]
                              return (
                                <tr key={infraReleaseEntryKey(entry, releaseKeyCounts)}>
                                  <td>
                                    <code className="infra-env-key">{breakablePath(entry.bundle_path)}</code>
                                  </td>
                                  <td>
                                    <span className="infra-kind-badge">
                                      {RELEASE_FORMAT_LABELS[entry.format] ?? entry.format}
                                    </span>
                                  </td>
                                  <td>
                                    <span className="infra-muted">
                                      {[entry.package_name, entry.version].filter(Boolean).join(' · ') || '—'}
                                    </span>
                                  </td>
                                  <td>
                                    <span className={`infra-status-badge ${stMeta.badgeClass}`}>
                                      {tr(stMeta.label)}
                                    </span>
                                  </td>
                                  <td>
                                    <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                                      {entry.source_files.length === 0 ? (
                                        <span className="infra-muted">—</span>
                                      ) : (
                                        entry.source_files.map((src) =>
                                          isSafeInfraSourcePath(src) ? (
                                            <button
                                              key={`${entry.bundle_path}:src:${src}`}
                                              type="button"
                                              className="infra-link-btn"
                                              onClick={() => onOpenCode(src, 1)}
                                            >
                                              {breakablePath(src)}
                                            </button>
                                          ) : (
                                            <span key={`${entry.bundle_path}:src:${src}`} className="infra-muted">
                                              {src}
                                            </span>
                                          )
                                        )
                                      )}
                                      {entry.warning && (
                                        <span style={{ fontSize: 11.5, color: 'var(--color-error-red)' }}>
                                          {entry.warning}
                                        </span>
                                      )}
                                    </div>
                                  </td>
                                </tr>
                              )
                            })}
                          </tbody>
                        </table>
                      </div>
                    )}
                  </>
                )}
              </section>
            )
          })()}

          {/* Mục 4: Liên kết Helm .Values (E05) */}
          {infraData.helm_values_links.length > 0 && (
            <section className="infra-section" aria-label={tr('Liên kết Helm .Values')}>
              <header className="infra-section-head">
                <h3 className="infra-section-title">{tr('Liên kết Helm .Values')}</h3>
                <span className="infra-count">{formatNumber(filteredHelmLinks.length)}</span>
              </header>
              {filteredHelmLinks.length === 0 ? (
                <p className="infra-empty-sub">{tr('Không có liên kết Helm .Values nào khớp bộ lọc.')}</p>
              ) : (
                <div className="infra-table-wrap">
                  <table className="infra-table">
                    <thead>
                      <tr>
                        <th>{tr('Khóa .Values')}</th>
                        <th>Chart</th>
                        <th>{tr('Template YAML')}</th>
                        <th>{tr('Tệp Values')}</th>
                      </tr>
                    </thead>
                    <tbody>
                      {filteredHelmLinks.map((link, idx) => (
                        <tr key={`${link.chart_path}:${link.template_file}:${link.value_key}:${idx}`}>
                          <td>
                            <code className="infra-env-key">{link.value_key}</code>
                            {link.resolved_key && link.resolved_key !== link.value_key && (
                              <span className="infra-used-sym"> → {link.resolved_key}</span>
                            )}
                          </td>
                          <td>
                            <span className="infra-chip">{link.chart_path}</span>
                          </td>
                          <td>
                            <button
                              type="button"
                              className="infra-link-btn"
                              onClick={() => onOpenCode(link.template_file, link.line ?? 1)}
                            >
                              {breakablePath(link.template_file)}:{link.line ?? 1}
                            </button>
                          </td>
                          <td>
                            <button
                              type="button"
                              className="infra-link-btn"
                              onClick={() => onOpenCode(link.values_file, 1)}
                            >
                              {breakablePath(link.values_file)}
                            </button>
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </section>
          )}

          {/* Mục 5: Bảng biến môi trường */}
          <section className="infra-section" aria-label={tr('Biến môi trường & Cấu hình')}>
            <header className="infra-section-head">
              <h3 className="infra-section-title">{tr('Bảng biến môi trường')}</h3>
              <span className="infra-count">
                {formatNumber(filteredEnvVars.length > 0 ? filteredEnvVars.length : filteredEnvRefs.length)}
              </span>
            </header>
            {filteredEnvVars.length === 0 && filteredEnvRefs.length === 0 ? (
              <p className="infra-empty-sub">{tr('Không có biến môi trường nào khớp bộ lọc.')}</p>
            ) : (
              <>
                {filteredEnvVars.length > 0 && (
                  <div className="infra-table-wrap">
                    <table className="infra-table">
                      <thead>
                        <tr>
                          <th>{tr('Khóa biến (Key)')}</th>
                          <th>{tr('Giá trị')}</th>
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
                              <span className="infra-status-badge is-muted">{tr('Đã ẩn giá trị')}</span>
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
                                <span className="infra-status-badge is-warn">{tr('Thiếu trong mẫu')}</span>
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

                {filteredEnvRefs.length > 0 && (
                  <div className="infra-table-wrap">
                    <table className="infra-table" aria-label={tr('Tham chiếu biến môi trường chi tiết')}>
                      <thead>
                        <tr>
                          <th>{tr('Khóa biến (Key)')}</th>
                          <th>{tr('Giá trị')}</th>
                          <th>{tr('Nguồn khai báo')}</th>
                          <th>.env.example</th>
                          <th>{tr('Vị trí tệp')}</th>
                        </tr>
                      </thead>
                      <tbody>
                        {filteredEnvRefs.map((ref, idx) => (
                          <tr key={`${ref.key}:${ref.source_file}:${ref.line ?? idx}`}>
                            <td>
                              <code className="infra-env-key">{ref.key}</code>
                            </td>
                            <td>
                              <span className="infra-status-badge is-muted">{tr('Đã ẩn giá trị')}</span>
                            </td>
                            <td>
                              <span className="infra-chip">{ref.source_kind}</span>
                            </td>
                            <td>
                              {ref.defined_in_example ? (
                                <span className="infra-status-badge is-ok">{tr('Có trong mẫu')}</span>
                              ) : (
                                <span className="infra-status-badge is-muted">{tr('Không có')}</span>
                              )}
                            </td>
                            <td>
                              <button
                                type="button"
                                className="infra-link-btn"
                                onClick={() => onOpenCode(ref.source_file, ref.line ?? 1)}
                              >
                                {breakablePath(ref.source_file)}
                                {ref.line ? `:${ref.line}` : ''}
                              </button>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </>
            )}
          </section>
        </div>
      )}
    </ViewShell>
    </div>
  )
}
