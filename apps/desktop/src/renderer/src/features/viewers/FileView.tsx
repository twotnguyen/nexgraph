import { useEffect, useState, type ComponentProps } from 'react'
import type { AgentContextItem, AgentMode } from '@nexgraph/contracts/agent-types'
import { tr } from '../../i18n/strings'
import { useCommand } from '../../shared/lib/commands'
import { EditorTab } from '../editor/EditorTab'
import { delimiterFor } from './csv'
import { ImageViewer, isImageFile } from './ImageViewer'
import { observeBuffer } from './modelBuffer'
import { SqliteExternalViewer } from './SqliteExternalViewer'
import { TableViewer } from './TableViewer'

const SQLITE_FILE_RE = /\.(?:sqlite|sqlite3|db)$/i

export interface FileViewProps extends ComponentProps<typeof EditorTab> {
  onAskNex?: (text: string, opts?: { mode?: AgentMode; context?: AgentContextItem }) => void
}

/** SVG giữ nguyên editor sau khi chuyển chế độ để không mất sửa đổi chưa lưu; CSV/TSV mở ở mã nguồn như Wu; SQLite/DB mở qua Engine chỉ đọc (PRAGMA trusted_schema = OFF). */
export function FileView({ active = true, onAskNex, ...props }: FileViewProps) {
  const svg = /\.svg$/i.test(props.file)
  const sqlite = SQLITE_FILE_RE.test(props.file)
  const delimited = !sqlite && delimiterFor(props.file) !== null
  const [showSource, setShowSource] = useState(false)
  const [openedSource, setOpenedSource] = useState(false)
  const [showTable, setShowTable] = useState(false)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [sourceText, setSourceText] = useState<string | null>(null)
  useEffect(() => {
    if (!svg || !openedSource) return
    const buffer = observeBuffer(props.projectId, props.file, setSourceText)
    return () => buffer.dispose()
  }, [svg, openedSource, props.projectId, props.file])
  useCommand('table.preview', () => setShowTable((shown) => !shown), active && delimited)
  useCommand('svg.toggle_source', () => {
    setOpenedSource(true)
    setShowSource((shown) => !shown)
  }, active && svg)
  if (sqlite) return (
    <SqliteExternalViewer
      projectId={props.projectId}
      file={props.file}
      active={active}
      loadError={loadError}
      onClose={props.onClose}
      onAskNex={onAskNex
        ? (ctx) => onAskNex(
            tr('Phân tích CSDL SQLite "{title}" ({file}): {summary}', {
              title: ctx.title ?? props.file,
              file: ctx.file,
              summary: ctx.summary ?? ''
            }),
            {
              mode: 'ask',
              context: {
                kind: 'view',
                viewId: ctx.viewId,
                title: ctx.title ?? props.file,
                summary: ctx.summary ?? '',
                ...(ctx.filters ? { filters: ctx.filters } : {}),
                ...(ctx.entityIds ? { entityIds: ctx.entityIds } : {})
              }
            }
          )
        : undefined}
    />
  )
  if (delimited) return <>
    <EditorTab {...props} active={active && !showTable} onViewTable={() => setShowTable(true)}
      onLoadError={(file, error) => { setLoadError(error); props.onLoadError?.(file, error) }} />
    {showTable && <TableViewer
      projectId={props.projectId}
      file={props.file}
      active={active}
      loadError={loadError}
      onOpenLine={(line) => props.onOpenFile?.(props.file, line)}
      onAskNex={onAskNex
        ? (ctx) => onAskNex(
            tr('Phân tích bảng "{title}" ({file}): {summary}', {
              title: ctx.title ?? props.file,
              file: ctx.file,
              summary: ctx.summary ?? ''
            }),
            {
              mode: 'ask',
              context: {
                kind: 'view',
                viewId: ctx.viewId,
                title: ctx.title ?? props.file,
                summary: ctx.summary ?? '',
                ...(ctx.filters ? { filters: ctx.filters } : {}),
                ...(ctx.entityIds ? { entityIds: ctx.entityIds } : {})
              }
            }
          )
        : undefined}
      onViewSource={() => setShowTable(false)}
    />}
  </>
  if (!isImageFile(props.file)) return <EditorTab {...props} active={active} />
  return <>
    {svg && openedSource && <EditorTab {...props} active={active && showSource} onViewImage={() => setShowSource(false)} />}
    <ImageViewer projectId={props.projectId} file={props.file} active={active && !showSource} onClose={props.onClose}
      sourceText={sourceText ?? undefined} onViewSource={svg ? () => { setOpenedSource(true); setShowSource(true) } : undefined} />
  </>
}
