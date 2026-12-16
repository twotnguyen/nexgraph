import { useCallback, useMemo, useState } from 'react'
import type { DbDiagnostic, DbDiagnosticRule, DbTable } from '@nexgraph/contracts/db-types'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { msgText, type Message } from '../../shared/lib/messages'
import { DbCopyButton, useCopyFeedback } from './DbCopyButton'
import { combinedFixes, groupDiagnostics, ruleLabel, SEVERITIES, severityLabel, type DbSeverity } from './lib/diagnosticGroups'

function CopyFix({ label, text }: { label: string; text: string }) {
  const [error, setError] = useState<Message | null>(null)
  const onError = useCallback((err: unknown) => setError(errorMsg(err)), [])
  const { copied, copy } = useCopyFeedback(onError)
  return (
    <>
      <DbCopyButton
        className="db-toast-action"
        label={label}
        copied={copied}
        onClick={() => {
          setError(null)
          copy(text)
        }}
      />
      {error && (
        <span className="db-doc-status is-error" role="alert">
          {msgText(error)}
        </span>
      )}
    </>
  )
}

export interface DbDiagnosticsPanelProps {
  diagnostics: readonly DbDiagnostic[]
  /** Bảng đang xem ở bảng thông tin; `null` khi xem chẩn đoán của cả lược đồ. */
  currentTableId: string | null
  tablesById: ReadonlyMap<string, DbTable>
  onSelectTable: (tableId: string) => void
  onOpenCode: (file: string, line?: number) => void
}

/** Danh sách chẩn đoán nhóm theo luật, có lọc mức độ và lọc theo bảng. Mỗi mục là một dòng, bấm để xem chi tiết. */
export function DbDiagnosticsPanel({ diagnostics, currentTableId, tablesById, onSelectTable, onOpenCode }: DbDiagnosticsPanelProps) {
  const [severity, setSeverity] = useState<DbSeverity | null>(null)
  const [query, setQuery] = useState('')
  // Nhóm người dùng đã tự mở hoặc đóng; chưa đụng tới thì chỉ nhóm nặng nhất mở.
  const [toggled, setToggled] = useState<ReadonlyMap<DbDiagnosticRule, boolean>>(new Map())
  const [openItem, setOpenItem] = useState<string | null>(null)

  const tableName = useCallback((tableId: string) => tablesById.get(tableId)?.name ?? tableId, [tablesById])
  const present = useMemo(() => SEVERITIES.filter((level) => diagnostics.some((d) => d.severity === level)), [diagnostics])
  const activeSeverity = severity && present.includes(severity) ? severity : null
  const needle = currentTableId ? '' : query.trim().toLowerCase()
  const groups = useMemo(
    () =>
      groupDiagnostics(
        diagnostics.filter(
          (d) => (!activeSeverity || d.severity === activeSeverity) && (!needle || (tablesById.get(d.table_id)?.full_name ?? d.table_id).toLowerCase().includes(needle))
        )
      ),
    [diagnostics, activeSeverity, needle, tablesById]
  )

  if (diagnostics.length === 0) return <p className="muted">{tr('Không có cảnh báo chẩn đoán nào cho phạm vi này.')}</p>

  return (
    <>
      {present.length > 1 && (
        <div className="db-schema-pills" role="group" aria-label={tr('Lọc theo mức độ')}>
          <button type="button" className="db-pill-btn" aria-pressed={activeSeverity === null} onClick={() => setSeverity(null)}>
            {tr('Mọi mức')}
          </button>
          {present.map((level) => (
            <button key={level} type="button" className="db-pill-btn" aria-pressed={activeSeverity === level} onClick={() => setSeverity(level)}>
              {`${severityLabel(level)} (${diagnostics.filter((d) => d.severity === level).length})`}
            </button>
          ))}
        </div>
      )}
      {!currentTableId && (
        <input
          type="search"
          className="db-diag-filter"
          aria-label={tr('Lọc chẩn đoán theo bảng')}
          placeholder={tr('Lọc theo bảng…')}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />
      )}
      {groups.length === 0 && <p className="muted">{tr('Không có vấn đề nào khớp bộ lọc.')}</p>}
      {groups.map((group, index) => {
        const open = toggled.get(group.rule) ?? index === 0
        const fixes = combinedFixes(group.items, tableName)
        return (
          <section key={group.rule} className={`db-diag-group is-${group.severity}`}>
            <button
              type="button"
              className="db-diag-group-head"
              aria-expanded={open}
              title={group.rule}
              onClick={() => setToggled(new Map(toggled).set(group.rule, !open))}
            >
              <span className="db-diag-caret" aria-hidden="true">{open ? '▾' : '▸'}</span>
              <span className="db-diag-group-name">{ruleLabel(group.rule)}</span>
              <span className="db-diag-group-level">{severityLabel(group.severity)}</span>
              <span className="db-diag-badge">{group.items.length}</span>
            </button>
            {open && (
              <>
                {fixes && (
                  <div className="db-diag-group-actions">
                    <CopyFix label={tr('Sao chép tất cả cách sửa')} text={fixes} />
                  </div>
                )}
                <ul className="db-diag-items">
                  {group.items.map((diag) => {
                    const expanded = openItem === diag.id
                    const target = tablesById.get(diag.table_id)
                    return (
                      <li key={diag.id} className={`db-diag-item is-${diag.severity}`}>
                        <button type="button" className="db-diag-item-head" aria-expanded={expanded} onClick={() => setOpenItem(expanded ? null : diag.id)}>
                          <code className="db-diag-item-target">
                            {tableName(diag.table_id)}
                            {diag.column_name ? `.${diag.column_name}` : ''}
                          </code>
                          <span className="db-diag-item-title">{diag.title}</span>
                        </button>
                        {expanded && (
                          <div className="db-diag-item-body">
                            <p className="db-diag-detail">{diag.detail}</p>
                            {diag.fix && <pre className="db-diag-fix">{diag.fix.snippet}</pre>}
                            <div className="db-diag-actions">
                              {diag.fix && <CopyFix label={tr('Sao chép cách sửa')} text={diag.fix.snippet} />}
                              {target && target.id !== currentTableId && (
                                <button type="button" className="db-toast-action" onClick={() => onSelectTable(target.id)}>
                                  {target.full_name}
                                </button>
                              )}
                              {diag.file && (
                                <button type="button" className="db-toast-action" onClick={() => onOpenCode(diag.file as string, diag.line ?? 1)}>
                                  {tr('Mở mã')}
                                </button>
                              )}
                            </div>
                          </div>
                        )}
                      </li>
                    )
                  })}
                </ul>
              </>
            )}
          </section>
        )
      })}
    </>
  )
}
