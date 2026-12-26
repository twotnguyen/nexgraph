/**
 * Góc nhìn "Từ điển dữ liệu": danh sách bảng bên trái, bảng mô tả cột bên phải (kiểu, NULL, khoá, mặc định, tham chiếu).
 *
 * Luật trình bày: là tài liệu tra cứu nên dùng bảng thật (`<table>` có `<th scope>`), không phải sơ đồ. Mô tả bảng và cột lấy từ mã
 * nguồn hoặc do người dùng nhập tại chỗ (chữ tự nhập thắng). Cột "Giá trị cho phép" chỉ hiện khi bảng có cột kiểu enum.
 * Chỉ dựng cột của bảng đang chọn, danh sách bảng bên trái dựng nhẹ (một nút mỗi bảng) nên không cần ảo hoá thêm.
 */
import { useEffect, useMemo, useState } from 'react'
import { tr } from '../../../i18n/strings'
import { msgText } from '../../../shared/lib/messages'
import { CanvasState } from '../../../shared/ui/CanvasState'
import { DbEditableText } from '../DbEditableText'
import { DbOrphanNotes } from '../DbOrphanNotes'
import { columnDescKey, useDbAnnotations } from '../lib/dbAnnotations'
import { useColumnMatcher } from '../lib/dbQuery'
import { useDbData } from '../lib/useDbData'

export interface DataDictionaryModeProps {
  projectId: string
  refreshKey: string | number
  /** Id các bảng còn lại sau bộ lọc tìm kiếm và schema của thanh công cụ. */
  visibleTableIds: ReadonlySet<string>
  /** Bảng đang chọn ở vỏ (từ Inspector hoặc chế độ khác); đồng bộ vào danh sách khi có. */
  selectedTableId: string | null
  onInspectTable: (tableId: string) => void
  onOpenCode: (file: string, line?: number) => void
  onResetFilters: () => void
}

export function DataDictionaryMode({
  projectId,
  refreshKey,
  visibleTableIds,
  selectedTableId,
  onInspectTable,
  onOpenCode,
  onResetFilters
}: DataDictionaryModeProps) {
  const { data, loading, error, reload } = useDbData('dictionary', projectId, refreshKey)
  const [activeId, setActiveId] = useState<string | null>(null)
  const matches = useColumnMatcher()
  const notes = useDbAnnotations()

  const tables = useMemo(() => (data?.tables ?? []).filter((t) => visibleTableIds.has(t.id)), [data, visibleTableIds])

  useEffect(() => {
    if (selectedTableId && tables.some((t) => t.id === selectedTableId)) setActiveId(selectedTableId)
  }, [selectedTableId, tables])

  const active = tables.find((t) => t.id === activeId) ?? tables[0] ?? null

  if (loading) return <CanvasState kind="loading" message={tr('Đang dựng từ điển dữ liệu…')} />
  if (error) return <CanvasState kind="error" message={msgText(error)} onRetry={reload} />

  if (tables.length === 0 || !active) {
    return (
      <div className="db-zero-state">
        <div className="db-zero-card">
          <h2>{tr('Không tìm thấy bảng hoặc cột phù hợp')}</h2>
          <p>{tr('Thử từ khoá khác hoặc bỏ lọc schema để xem lại toàn bộ lược đồ.')}</p>
          <div className="db-zero-actions">
            <button type="button" className="db-tool-btn" onClick={onResetFilters}>
              {tr('Xoá bộ lọc')}
            </button>
          </div>
        </div>
      </div>
    )
  }

  const hasEnumValues = active.columns.some((column) => (column.enum_values?.length ?? 0) > 0)

  return (
    <section className="db-doc-area db-dict" aria-label={tr('Từ điển dữ liệu')}>
      <nav className="db-dict-list" aria-label={tr('Danh sách bảng')}>
        <p className="db-dict-count">{tr('Bảng ({count})', { count: tables.length })}</p>
        <ul>
          {tables.map((table) => (
            <li key={table.id}>
              <button
                type="button"
                className="db-dict-item"
                aria-current={table.id === active.id ? 'true' : undefined}
                onClick={() => setActiveId(table.id)}
              >
                <span className="db-dict-item-name">{table.name}</span>
                {table.schema !== 'public' && <span className="db-dict-item-schema">{table.schema}</span>}
              </button>
            </li>
          ))}
        </ul>
      </nav>

      <article className="db-dict-detail" aria-label={active.full_name}>
        <header className="db-dict-head">
          <div>
            <h2 className="db-doc-title">{active.full_name}</h2>
            <p className="db-doc-hint">
              {tr('{columns} cột · {fks} khoá ngoại · {refs} cột khác tham chiếu tới', {
                columns: active.columns.length,
                fks: active.foreign_key_count,
                refs: active.referenced_by.length,
                columnCount: active.columns.length,
                fkCount: active.foreign_key_count,
                refCount: active.referenced_by.length
              })}
              {active.primary_key.length > 0 && ` · ${tr('Khoá chính')}: ${active.primary_key.join(', ')}`}
            </p>
          </div>
          <div className="db-doc-actions">
            {active.source_file && (
              <button
                type="button"
                className="db-tool-btn"
                title={active.source_file}
                onClick={() => onOpenCode(active.source_file as string, active.line_start ?? undefined)}
              >
                {tr('Mở nguồn')}
              </button>
            )}
            <button type="button" className="db-tool-btn" onClick={() => onInspectTable(active.id)}>
              {tr('Liên kết mã nguồn')}
            </button>
          </div>
        </header>
        <div className="db-dict-desc">
          <DbEditableText
            key={active.full_name}
            userValue={notes.get('table_desc', active.full_name)}
            fromCode={active.description}
            label={tr('Sửa mô tả bảng {name}', { name: active.name })}
            onSave={(value) => notes.save('table_desc', active.full_name, value)}
          />
        </div>

        <table className="db-dict-table">
          <thead>
            <tr>
              <th scope="col">{tr('Cột')}</th>
              <th scope="col">{tr('Kiểu')}</th>
              <th scope="col">NULL</th>
              <th scope="col">{tr('Khoá')}</th>
              <th scope="col">{tr('Mặc định')}</th>
              <th scope="col">{tr('Tham chiếu')}</th>
              {hasEnumValues && <th scope="col">{tr('Giá trị cho phép')}</th>}
              <th scope="col">{tr('Mô tả')}</th>
            </tr>
          </thead>
          <tbody>
            {active.columns.map((column) => (
              <tr key={`${active.full_name}.${column.name}`} className={matches(column.name) ? 'is-match' : undefined}>
                <th scope="row" className={column.is_pk ? 'is-pk' : undefined}>
                  {column.name}
                </th>
                <td className="mono">{column.data_type}</td>
                <td>{column.nullable ? tr('Có') : tr('Không')}</td>
                <td>{column.key}</td>
                <td className="mono">
                  {column.default ?? ''}
                  {column.default && column.default_origin === 'app' && <span className="db-dict-origin"> {tr('(ứng dụng)')}</span>}
                </td>
                <td>
                  {column.references && (
                    <button
                      type="button"
                      className="db-dict-link"
                      onClick={() => {
                        const targetId = column.references?.table_id
                        if (!targetId) return
                        if (visibleTableIds.has(targetId)) setActiveId(targetId)
                        else onInspectTable(targetId)
                      }}
                    >
                      {column.references.table}.{column.references.column}
                      <span className="db-dict-ondelete"> {column.references.on_delete}</span>
                    </button>
                  )}
                </td>
                {hasEnumValues && <td className="db-dict-values">{column.enum_values?.join(' · ') ?? ''}</td>}
                <td className="db-dict-note">
                  <DbEditableText
                    userValue={notes.get('column_desc', columnDescKey(active.full_name, column.name))}
                    fromCode={column.description}
                    label={tr('Sửa mô tả cột {name}', { name: column.name })}
                    onSave={(value) => notes.save('column_desc', columnDescKey(active.full_name, column.name), value)}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>

        {active.indexes.length > 0 && (
          <section className="db-dict-extra" aria-label={tr('Chỉ mục')}>
            <h3>{tr('Chỉ mục')}</h3>
            <ul>
              {active.indexes.map((index) => (
                <li key={index.name}>
                  <span className="mono">{index.name}</span>: {index.columns.join(', ')}
                  {index.is_unique && <span className="db-dict-tag"> {tr('duy nhất')}</span>}
                </li>
              ))}
            </ul>
          </section>
        )}

        {active.referenced_by.length > 0 && (
          <section className="db-dict-extra" aria-label={tr('Được tham chiếu bởi')}>
            <h3>{tr('Được tham chiếu bởi')}</h3>
            <ul>
              {active.referenced_by.map((ref) => (
                <li key={`${ref.table_id}.${ref.column}`}>
                  <button
                    type="button"
                    className="db-dict-link"
                    onClick={() => {
                      if (visibleTableIds.has(ref.table_id)) setActiveId(ref.table_id)
                      else onInspectTable(ref.table_id)
                    }}
                  >
                    {ref.table}.{ref.column}
                  </button>
                  <span className="db-dict-ondelete"> {ref.on_delete}</span>
                </li>
              ))}
            </ul>
          </section>
        )}
        {data && <DbOrphanNotes tables={data.tables} />}
      </article>
    </section>
  )
}
