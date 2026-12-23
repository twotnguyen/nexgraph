import type { CoverageSummary, GraphStats, ParseErrorItem, RefreshResult } from '@nexgraph/contracts/graph-types'
import { tr } from '../../i18n/strings'
import { msg, type Message } from '../../shared/lib/messages'

export type CoverageGroupKey = 'included' | 'partial' | 'excluded' | 'unindexed' | 'skipped' | 'failed'

export interface NormalizedParseErrorItem extends ParseErrorItem {
  line: number | null
  message: string
}

export const GRAPH_REFRESHED_EVENT = 'nexgraph:graph-refreshed'

export function emitGraphRefreshed(projectId: string, source: string): void {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return
  window.dispatchEvent(new CustomEvent(GRAPH_REFRESHED_EVENT, { detail: { projectId, source } }))
}

export function skippedRefreshMessage(reason: RefreshResult['reason']): Message {
  if (reason === 'pipeline_mismatch') {
    return msg('Đồ thị được dựng bằng chế độ lập chỉ mục khác; hãy chọn Index lại.')
  }
  if (reason === 'not_indexed') {
    return msg('Dự án chưa được lập chỉ mục; không thể làm mới tăng dần.')
  }
  if (reason === 'index_running' || reason === 'refresh_running') {
    return msg('Đang có tiến trình lập chỉ mục khác chạy; vui lòng thử lại sau.')
  }
  return msg('Đã bỏ qua lượt làm mới đồ thị.')
}

export function normalizeParseErrors(raw: GraphStats['parse_errors'] | null | undefined): NormalizedParseErrorItem[] {
  if (!raw) return []
  const items = Array.isArray(raw) ? raw : Array.isArray(raw.files) ? raw.files : []
  return items.map((item) => ({
    ...item,
    line: item.line ?? item.error_line ?? null,
    message: item.message ?? item.detail ?? ''
  }))
}

export interface CoverageGroupMeta {
  key: CoverageGroupKey
  label: () => string
  tone: 'green' | 'amber' | 'neutral' | 'danger'
}

export const COVERAGE_GROUPS: readonly CoverageGroupMeta[] = [
  { key: 'included', label: () => tr('Đã lập chỉ mục'), tone: 'green' },
  { key: 'partial', label: () => tr('Một phần'), tone: 'amber' },
  { key: 'excluded', label: () => tr('Loại trừ'), tone: 'neutral' },
  { key: 'unindexed', label: () => tr('Chưa lập chỉ mục'), tone: 'neutral' },
  { key: 'skipped', label: () => tr('Bỏ qua'), tone: 'neutral' },
  { key: 'failed', label: () => tr('Lỗi'), tone: 'danger' }
]

export function parseErrorGroup(kind: string): CoverageGroupKey {
  const k = kind.trim().toLowerCase()
  if (k === 'parse_partial' || k === 'partial') return 'partial'
  if (k === 'oversized' || k === 'skipped') return 'skipped'
  if (k === 'excluded') return 'excluded'
  if (k === 'unindexed' || k === 'unmapped') return 'unindexed'
  return 'failed'
}

export function parseErrorKindLabel(kind: string): string {
  const k = kind.trim().toLowerCase()
  if (k === 'parse_partial' || k === 'partial') return tr('Trích xuất một phần')
  if (k === 'parse_unusable') return tr('Lỗi cú pháp nặng')
  if (k === 'read') return tr('Lỗi đọc tệp')
  if (k === 'extract') return tr('Lỗi trích xuất')
  if (k === 'oversized' || k === 'skipped') return tr('Vượt kích thước / Bỏ qua')
  if (k === 'excluded') return tr('Bị loại trừ')
  if (k === 'unindexed' || k === 'unmapped') return tr('Chưa lập chỉ mục')
  return kind
}

export function filterParseErrorsByGroup<T extends ParseErrorItem>(
  errors: readonly T[],
  group: CoverageGroupKey
): T[] {
  return errors.filter((item) => parseErrorGroup(item.kind) === group)
}

/** Chỉ hiển thị `%` khi mẫu số ứng viên (`candidates > 0`) và `coverage_pct` xác định. */
export function coveragePercentLabel(coverage: CoverageSummary): string | null {
  if (
    coverage.candidates == null ||
    coverage.candidates <= 0 ||
    coverage.coverage_pct === null ||
    !Number.isFinite(coverage.coverage_pct)
  ) {
    return null
  }
  const rounded = Math.round(coverage.coverage_pct * 10) / 10
  return `${Number.isInteger(rounded) ? String(rounded) : rounded.toFixed(1)}%`
}
