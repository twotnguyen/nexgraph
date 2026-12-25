import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import type {
  AgentMode,
  AgentSessionUsageDetails,
  RuntimeCapabilitiesReport,
  RuntimeCapabilityRow,
  RuntimeCapabilitySupport
} from '@nexgraph/contracts/agent-types'
import type { NexModelEntry } from './nex/client'
import {
  NEX_DISABLED_TOOLS,
  NEX_ENABLED_TOOLS,
  NEX_THREAD_DISABLED_FEATURES,
  nexRuntimePolicyMetadata
} from './nex/config'
import { backupOpencodeDbOnVersionChange, NEX_RUNTIME_VERSION } from './nex/sidecar'

export type RuntimeManifestInfo = {
  version: string
  source: 'manifest' | 'bundled_constant'
  platforms: string[]
}

export type RuntimeProviderObservation = {
  id?: string | null
  model?: string | null
  hasPricing?: boolean | null
  supportsTools?: boolean | null
  isMocked?: boolean
  isCustom?: boolean
  isFree?: boolean
}

export type RuntimeObservedEvents = {
  usageReported?: boolean
  cacheReported?: boolean
  costReported?: boolean
  compactionObserved?: boolean
  reconnectObserved?: boolean
  steerSupported?: boolean
  forkReplaySupported?: boolean
}

const SECRET_RE = /\b(sk-|gsk_|AIza|xoxb-|ghp_)[A-Za-z0-9_-]{6,}|\beyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+|\bBearer\s+\S+|\bBasic\s+[A-Za-z0-9+/=]{8,}/gi

/** Che mọi chuỗi giống khoá API, JWT OAuth hoặc token Basic/Bearer trước khi xuất chẩn đoán (`K03`). */
export function sanitizeDiagnosticText(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null
  const trimmed = value.trim()
  if (!trimmed) return null
  return trimmed.replace(SECRET_RE, '***')
}

function defaultManifestPath(): string {
  const here = dirname(fileURLToPath(import.meta.url))
  const candidates = [
    join(here, '..', '..', '..', '..', '..', 'nex-runtime.json'),
    join(here, '..', '..', '..', '..', 'nex-runtime.json')
  ]
  return candidates.find((p) => existsSync(p)) ?? candidates[0]
}

/** Đọc manifest runtime OpenCode đóng gói (`nex-runtime.json`), dự phòng an toàn về `NEX_RUNTIME_VERSION`. */
export function readBundledRuntimeManifest(manifestPath = defaultManifestPath()): RuntimeManifestInfo {
  try {
    if (existsSync(manifestPath)) {
      const parsed = JSON.parse(readFileSync(manifestPath, 'utf8')) as {
        version?: unknown
        assets?: Record<string, unknown>
      }
      const version = typeof parsed.version === 'string' && parsed.version.trim()
        ? parsed.version.trim()
        : NEX_RUNTIME_VERSION
      const platforms = parsed.assets && typeof parsed.assets === 'object' ? Object.keys(parsed.assets) : []
      return { version, source: 'manifest', platforms }
    }
  } catch { /* manifest hỏng hoặc không đọc được ở bản đóng gói: dùng hằng số đóng gói */ }
  return { version: NEX_RUNTIME_VERSION, source: 'bundled_constant', platforms: [] }
}

/** Tìm đường dẫn bản sao lưu `opencode.db` mới nhất (không đọc nội dung CSDL hoặc token OAuth). */
export function findLatestOpencodeDbBackup(homeDir: string): string | null {
  try {
    const backupDir = join(homeDir, '.local', 'share', 'opencode', 'backups')
    if (!existsSync(backupDir)) return null
    const files = readdirSync(backupDir)
      .filter((name) => name.endsWith('-opencode.db'))
      .sort()
    const latest = files.at(-1)
    return latest ? join(backupDir, latest) : null
  } catch {
    return null
  }
}

/** Đảm bảo sao lưu `opencode.db` khi nâng phiên bản runtime (`P0-18`), trả đường dẫn sao lưu mới nhất nếu có. */
export function ensureOpencodeDbBackupForRuntime(
  homeDir: string,
  targetVersion = NEX_RUNTIME_VERSION,
  log?: (line: string) => void
): string | null {
  const created = backupOpencodeDbOnVersionChange(homeDir, targetVersion, log)
  return created ?? findLatestOpencodeDbBackup(homeDir)
}

function diffCapabilityReports(prev: RuntimeCapabilitiesReport | null | undefined, next: Omit<RuntimeCapabilitiesReport, 'changes_since_last'>): string[] {
  if (!prev) return []
  const changes: string[] = []
  if (prev.runtime_version !== next.runtime_version) {
    changes.push(`runtime_version: ${prev.runtime_version} -> ${next.runtime_version}`)
  }
  if ((prev.provider ?? null) !== (next.provider ?? null)) {
    changes.push(`provider: ${prev.provider ?? 'none'} -> ${next.provider ?? 'none'}`)
  }
  if ((prev.model ?? null) !== (next.model ?? null)) {
    changes.push(`model: ${prev.model ?? 'none'} -> ${next.model ?? 'none'}`)
  }
  if (prev.tool_access.read_only !== next.tool_access.read_only) {
    changes.push(`read_only: ${String(prev.tool_access.read_only)} -> ${String(next.tool_access.read_only)}`)
  }
  if (prev.tool_access.network_allowed !== next.tool_access.network_allowed) {
    changes.push(`network_allowed: ${String(prev.tool_access.network_allowed)} -> ${String(next.tool_access.network_allowed)}`)
  }
  const prevMap = new Map(prev.capabilities.map((row) => [row.feature, row.status]))
  for (const row of next.capabilities) {
    const oldStatus = prevMap.get(row.feature)
    if (oldStatus !== undefined && oldStatus !== row.status) {
      changes.push(`${row.feature}: ${oldStatus} -> ${row.status}`)
    } else if (oldStatus === undefined) {
      changes.push(`${row.feature}: added (${row.status})`)
    }
  }
  return changes
}

/**
 * Dựng bảng năng lực runtime OpenCode (`K03` / `@runtime.capabilities`):
 * - Tách rõ năng lực hỗ trợ, không hỗ trợ, chưa đo hoặc giả lập.
 * - Không gửi probe kiểm hạn mức tự động, không giả danh client, không rò API key/OAuth token.
 * - Giữ nguyên mô hình thread-only và giữ tắt `subagent`, `opencode.tool.cross-session`,
 *   `opencode.browser`, `opencode.warming`, `classify`, `session-interrupt`.
 */
export function buildRuntimeCapabilitiesReport(input: {
  manifestPath?: string
  runtimeVersion?: string
  homeDir?: string
  backupOnUpgrade?: boolean
  provider?: RuntimeProviderObservation | null
  modelEntry?: NexModelEntry | null
  observed?: RuntimeObservedEvents | null
  /** Chi tiết usage thực tế đã đo trong phiên (`@session.usage`), dùng để chuyển trạng thái khỏi `unmeasured`. */
  observedUsage?: AgentSessionUsageDetails | null
  mode?: AgentMode
  /** Ghi đè chỉ đọc (ví dụ `!workspaceTrust.trusted` từ Main IPC); mặc định `mode !== 'edit'`. */
  readOnly?: boolean
  allowNetwork?: boolean
  allowedMcpTools?: readonly string[]
  previousReport?: RuntimeCapabilitiesReport | null
  now?: number
} = {}): RuntimeCapabilitiesReport {
  const manifest = input.runtimeVersion
    ? { version: input.runtimeVersion, source: 'manifest' as const, platforms: [] }
    : readBundledRuntimeManifest(input.manifestPath)
  const policy = nexRuntimePolicyMetadata()
  const mode = input.mode ?? 'ask'
  const readOnly = input.readOnly ?? (mode !== 'edit')
  const isMocked = input.provider?.isMocked === true
  const observed = input.observed ?? {}
  const observedUsage = input.observedUsage ?? null
  const modelEntry = input.modelEntry ?? null

  const hasMeasuredTurns = Boolean(
    observedUsage && (
      observedUsage.turns.length > 0
      || observedUsage.total.inputTokens > 0
      || observedUsage.total.outputTokens > 0
    )
  )
  const hasCacheTokens = Boolean(
    observedUsage && (
      observedUsage.total.cacheReadTokens > 0
      || observedUsage.total.cacheWriteTokens > 0
      || observedUsage.turns.some((t) => t.cacheReadTokens > 0 || t.cacheWriteTokens > 0)
    )
  )
  const hasMeasuredCost = Boolean(
    observedUsage && (
      observedUsage.total.costUsd !== null
      || observedUsage.turns.some((t) => t.costUsd !== null)
    )
  )

  const usageReported = observed.usageReported === true || hasMeasuredTurns
  const cacheReported = observed.cacheReported === true || hasCacheTokens
  const costReported = observed.costReported === true || hasMeasuredCost

  const dbBackupPath = input.homeDir
    ? (input.backupOnUpgrade
        ? ensureOpencodeDbBackupForRuntime(input.homeDir, manifest.version)
        : findLatestOpencodeDbBackup(input.homeDir))
    : null

  const pricingKnown = modelEntry?.cost !== undefined
    || input.provider?.hasPricing === true
    || costReported
  const pricingStatus: RuntimeCapabilitySupport = isMocked
    ? 'mocked'
    : pricingKnown
      ? 'supported'
      : input.provider?.hasPricing === false || hasMeasuredTurns
        ? 'unsupported'
        : 'unmeasured'

  const usageStatus: RuntimeCapabilitySupport = isMocked
    ? 'mocked'
    : usageReported
      ? 'supported'
      : 'unmeasured'

  const cacheStatus: RuntimeCapabilitySupport = isMocked
    ? 'mocked'
    : cacheReported
      ? 'supported'
      : hasMeasuredTurns
        ? 'unsupported'
        : 'unmeasured'

  const capabilities: RuntimeCapabilityRow[] = [
    {
      feature: 'usage',
      status: usageStatus,
      source: isMocked ? 'simulated' : usageReported ? 'observed' : 'manifest',
      detail: usageStatus === 'unmeasured'
        ? 'Chưa nhận được bản ghi token từ provider trong phiên này (không tự probe hạn mức).'
        : 'Theo dõi idempotent theo turnId/eventId.'
    },
    {
      feature: 'pricing',
      status: pricingStatus,
      source: isMocked ? 'simulated' : costReported || hasMeasuredTurns ? 'observed' : modelEntry?.cost ? 'provider_config' : 'manifest',
      detail: pricingStatus === 'unmeasured' || pricingStatus === 'unsupported'
        ? 'Thiếu bảng giá provider: trả costUsd = null (không tự suy thành $0).'
        : 'Có bảng giá từ cấu hình model hoặc phản hồi provider.'
    },
    {
      feature: 'cache',
      status: cacheStatus,
      source: isMocked ? 'simulated' : cacheReported || hasMeasuredTurns ? 'observed' : 'manifest',
      detail: cacheStatus === 'unmeasured'
        ? 'Chưa quan sát được trường cacheRead/cacheWrite từ provider.'
        : cacheStatus === 'unsupported'
          ? 'Đã đo phiên thực tế nhưng provider chưa báo cacheRead/cacheWrite.'
          : 'Theo dõi cacheRead/cacheWrite độc lập, không cộng trùng lặp.'
    },
    {
      feature: 'compaction',
      status: 'supported',
      source: observed.compactionObserved ? 'observed' : 'manifest',
      detail: 'Nén 2 ngưỡng (reserveTokens / backgroundTokens) trên bản sao sau khi lọc SourcePolicy.'
    },
    {
      feature: 'reconnect',
      status: 'supported',
      source: observed.reconnectObserved ? 'observed' : 'manifest',
      detail: 'Nối lại luồng SSE chỉ đọc; không tự phát lại lệnh ghi và không tái dùng token duyệt cũ.'
    },
    {
      feature: 'steer',
      status: observed.steerSupported === true ? 'supported' : 'unsupported',
      source: observed.steerSupported === true ? 'observed' : 'manifest',
      detail: observed.steerSupported === true
        ? 'Runtime hỗ trợ điều hướng lượt đang chạy.'
        : 'Giữ mô hình thread-only tuần tự; yêu cầu tiếp theo đi qua hàng đợi phiên.'
    },
    {
      feature: 'fork_replay',
      status: 'supported',
      source: observed.forkReplaySupported ? 'observed' : 'manifest',
      detail: 'Hỗ trợ forkSession và phát lại lịch sử JSONL khi sidecar mất phiên (404).'
    },
    {
      feature: 'question',
      status: 'supported',
      source: 'manifest',
      detail: 'Phiếu hỏi cấu trúc qua Form.Service / FormBridge (approval_granting=false, tách rời ApprovalGate).'
    },
    {
      feature: 'subagent',
      status: policy.subagentEnabled ? 'supported' : 'unsupported',
      source: 'manifest',
      detail: policy.subagentEnabled
        ? 'Tác tử con chỉ đọc nexgraph_reader với cô lập 3 tầng (gỡ general/explore, depth=1, steps=8, 0 quyền ghi/lệnh/mạng).'
        : 'Bị vô hiệu hoá bắt buộc trong mô hình thread-only của NexGraph.'
    },
    ...NEX_THREAD_DISABLED_FEATURES.map((feature): RuntimeCapabilityRow => ({
      feature,
      status: 'unsupported',
      source: 'manifest',
      detail: 'Bị vô hiệu hoá bắt buộc trong mô hình thread-only của NexGraph.'
    }))
  ]

  const disabledSet = new Set<string>(NEX_DISABLED_TOOLS)
  const writeTools = new Set<string>(['edit', 'write', 'shell', 'run_process'])
  const enabledBuiltin = NEX_ENABLED_TOOLS.filter((tool) => {
    if (disabledSet.has(tool)) return false
    if (readOnly && writeTools.has(tool)) return false
    if (!input.allowNetwork && (tool === 'webfetch' || tool === 'websearch')) return false
    return true
  })
  const mcpTools = (input.allowedMcpTools ?? ['nexgraph_*']).filter(
    (name) => !disabledSet.has(name) && !(readOnly && writeTools.has(name))
  )
  const allowedTools = [...new Set([...mcpTools, ...enabledBuiltin])]

  const safeProvider = sanitizeDiagnosticText(input.provider?.id ?? modelEntry?.providerID ?? null)
  const safeModel = sanitizeDiagnosticText(input.provider?.model ?? modelEntry?.id ?? null)

  const baseReport: Omit<RuntimeCapabilitiesReport, 'changes_since_last'> = {
    runtime: 'nex',
    runtime_version: manifest.version,
    db_backup_path: dbBackupPath,
    thread_model_isolation: policy.threadModelIsolation,
    provider: safeProvider,
    model: safeModel,
    capabilities,
    tool_access: {
      read_only: readOnly,
      allowed_tools: allowedTools,
      network_allowed: Boolean(input.allowNetwork)
    },
    checked_at: input.now ?? Date.now()
  }

  return {
    ...baseReport,
    changes_since_last: diffCapabilityReports(input.previousReport, baseReport)
  }
}

/** Định dạng bảng năng lực thành văn bản chỉ đọc cho ngữ cảnh `@runtime.capabilities` của Nex. */
export function formatRuntimeCapabilitiesForNex(report: RuntimeCapabilitiesReport): string {
  const lines = [
    `## @runtime.capabilities (OpenCode ${report.runtime_version}, thread-only)`,
    `- Provider: ${sanitizeDiagnosticText(report.provider) ?? 'chưa chọn'} · Model: ${sanitizeDiagnosticText(report.model) ?? 'chưa chọn'}`,
    `- Cô lập model theo thread: ${report.thread_model_isolation ? 'bật' : 'tắt'} · Sao lưu DB: ${report.db_backup_path ? 'đã có' : 'chưa có'}`,
    `- Quyền công cụ: ${report.tool_access.read_only ? 'chỉ đọc' : 'cho phép đề xuất sửa có duyệt'} · Mạng: ${report.tool_access.network_allowed ? 'có hỏi duyệt' : 'tắt'}`,
    '### Năng lực từng phần'
  ]
  for (const row of report.capabilities) {
    const detail = sanitizeDiagnosticText(row.detail)
    lines.push(`- ${row.feature}: ${row.status}${row.source ? ` (${row.source})` : ''}${detail ? ` — ${detail}` : ''}`)
  }
  if (report.changes_since_last && report.changes_since_last.length > 0) {
    lines.push('### Thay đổi so với lần kiểm trước')
    for (const change of report.changes_since_last) {
      lines.push(`- ${sanitizeDiagnosticText(change) ?? change}`)
    }
  }
  return lines.join('\n')
}

/** Lưu vết kiểm năng lực gần nhất theo dự án để tính `changes_since_last` mà không phình bộ nhớ. */
export class RuntimeCapabilitiesRegistry {
  private readonly lastByProject = new Map<string, RuntimeCapabilitiesReport>()
  private static readonly MAX_PROJECTS = 64

  inspect(projectId: string, input: Omit<Parameters<typeof buildRuntimeCapabilitiesReport>[0], 'previousReport'> = {}): RuntimeCapabilitiesReport {
    const previousReport = this.lastByProject.get(projectId) ?? null
    const report = buildRuntimeCapabilitiesReport({ ...input, previousReport })
    this.lastByProject.set(projectId, report)
    if (this.lastByProject.size > RuntimeCapabilitiesRegistry.MAX_PROJECTS) {
      const oldest = this.lastByProject.keys().next().value
      if (oldest !== undefined) this.lastByProject.delete(oldest)
    }
    return report
  }

  getLast(projectId: string): RuntimeCapabilitiesReport | null {
    return this.lastByProject.get(projectId) ?? null
  }

  clearProject(projectId: string): void {
    this.lastByProject.delete(projectId)
  }

  clearAll(): void {
    this.lastByProject.clear()
  }
}
