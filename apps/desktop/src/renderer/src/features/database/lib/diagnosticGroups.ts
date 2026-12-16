/** Gom chẩn đoán theo luật để danh sách vài chục vấn đề đọc được: nhóm nặng nhất đứng đầu. */
import type { DbDiagnostic, DbDiagnosticRule } from '@nexgraph/contracts/db-types'
import { tr } from '../../../i18n/strings'

export type DbSeverity = DbDiagnostic['severity']

export const SEVERITIES: readonly DbSeverity[] = ['error', 'warning', 'info']

const RANK: Record<DbSeverity, number> = { error: 3, warning: 2, info: 1 }

export function severityLabel(severity: DbSeverity): string {
  if (severity === 'error') return tr('Lỗi')
  if (severity === 'warning') return tr('Cảnh báo')
  return tr('Gợi ý')
}

export function ruleLabel(rule: DbDiagnosticRule): string {
  switch (rule) {
    case 'missing_fk_index':
      return tr('Khoá ngoại thiếu chỉ mục')
    case 'deep_cascade_chain':
      return tr('Chuỗi CASCADE sâu')
    case 'missing_primary_key':
      return tr('Thiếu khoá chính')
    case 'unused_table':
      return tr('Bảng chưa thấy mã nào dùng')
    case 'fk_cycle':
      return tr('Vòng khoá ngoại')
    case 'schema_conflict':
      return tr('Định nghĩa lệch nhau giữa các nguồn')
    case 'repeating_columns':
      return tr('Nhóm cột lặp (1NF)')
    case 'non_atomic_column':
      return tr('Cột chứa nhiều giá trị (1NF)')
    case 'partial_dependency':
      return tr('Phụ thuộc một phần (2NF)')
    case 'transitive_dependency':
      return tr('Phụ thuộc bắc cầu (3NF)')
    default:
      return rule
  }
}

export interface DiagnosticGroup {
  rule: DbDiagnosticRule
  /** Mức nặng nhất trong nhóm. */
  severity: DbSeverity
  items: DbDiagnostic[]
}

export function groupDiagnostics(diagnostics: readonly DbDiagnostic[]): DiagnosticGroup[] {
  const groups = new Map<DbDiagnosticRule, DiagnosticGroup>()
  for (const diag of diagnostics) {
    const group = groups.get(diag.rule)
    if (!group) groups.set(diag.rule, { rule: diag.rule, severity: diag.severity, items: [diag] })
    else {
      group.items.push(diag)
      if (RANK[diag.severity] > RANK[group.severity]) group.severity = diag.severity
    }
  }
  return [...groups.values()].sort((a, b) => RANK[b.severity] - RANK[a.severity] || b.items.length - a.items.length || a.rule.localeCompare(b.rule))
}

/** Gộp mọi đoạn sửa của một nhóm thành một bản chép, mỗi đoạn kèm chú thích tên bảng để biết dán vào đâu. */
export function combinedFixes(items: readonly DbDiagnostic[], tableName: (tableId: string) => string): string {
  const blocks: string[] = []
  const seen = new Set<string>()
  for (const diag of items) {
    if (!diag.fix) continue
    const comment = diag.fix.kind === 'sql' ? '--' : '//'
    const block = `${comment} ${tableName(diag.table_id)}\n${diag.fix.snippet}`
    if (seen.has(block)) continue
    seen.add(block)
    blocks.push(block)
  }
  return blocks.join('\n\n')
}
