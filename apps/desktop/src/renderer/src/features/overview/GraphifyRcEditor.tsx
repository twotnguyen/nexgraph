import { useEffect, useRef, useState } from 'react'
import type { GraphifyRcConfig } from '@nexgraph/contracts/graph-types'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { msg, msgText, type Message } from '../../shared/lib/messages'

interface LangRow {
  id: number
  ext: string
  lang: string
}

const MAX_VIZ_NODE_LIMIT = 1_000_000
const MAX_QUERY_BUDGET = 1_000_000
const MAX_QUERY_DEPTH = 6

function parseOptionalInt(raw: string, min: number, max: number): number | null | 'invalid' {
  const trimmed = raw.trim()
  if (!trimmed) return null
  if (!/^-?\d+$/.test(trimmed)) return 'invalid'
  const n = Number.parseInt(trimmed, 10)
  return Number.isInteger(n) && n >= min && n <= max ? n : 'invalid'
}

/** Trình chỉnh sửa trực quan 5 khoá cấu hình `.graphifyrc` (ngôn ngữ theo đuôi, giới hạn hiển thị, ngân sách/độ sâu truy vấn, hạ ưu tiên tài liệu). */
export function GraphifyRcEditor({ projectId }: { projectId: string }) {
  const [rows, setRows] = useState<LangRow[]>([])
  const [nextRowId, setNextRowId] = useState(1)
  const [vizLimit, setVizLimit] = useState('')
  const [queryBudget, setQueryBudget] = useState('')
  const [queryDepth, setQueryDepth] = useState('')
  const [demoteDocs, setDemoteDocs] = useState(false)
  const [loading, setLoading] = useState(true)
  const [saving, setSaving] = useState(false)
  const [status, setStatus] = useState<Message | null>(null)
  const [error, setError] = useState<Message | null>(null)
  const mountedRef = useRef(true)
  const projectIdRef = useRef(projectId)
  projectIdRef.current = projectId

  useEffect(() => {
    mountedRef.current = true
    return () => { mountedRef.current = false }
  }, [])

  useEffect(() => {
    let alive = true
    setLoading(true)
    setError(null)
    window.nexgraph.index.readGraphifyRc(projectId)
      .then((cfg) => {
        if (!alive) return
        const entries = Object.entries(cfg.languages ?? {})
        setRows(entries.map(([ext, lang], idx) => ({ id: idx + 1, ext, lang })))
        setNextRowId(entries.length + 1)
        setVizLimit(cfg.viz_node_limit != null ? String(cfg.viz_node_limit) : '')
        setQueryBudget(cfg.query_budget != null ? String(cfg.query_budget) : '')
        setQueryDepth(cfg.query_depth != null ? String(cfg.query_depth) : '')
        setDemoteDocs(cfg.demote_docs === true)
      })
      .catch((e: unknown) => {
        if (alive) setError(errorMsg(e))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => { alive = false }
  }, [projectId])

  const addRow = () => {
    setRows((prev) => [...prev, { id: nextRowId, ext: '', lang: '' }])
    setNextRowId((n) => n + 1)
    setStatus(null)
  }

  const updateRow = (id: number, field: 'ext' | 'lang', value: string) => {
    setRows((prev) => prev.map((row) => (row.id === id ? { ...row, [field]: value } : row)))
    setStatus(null)
  }

  const removeRow = (id: number) => {
    setRows((prev) => prev.filter((row) => row.id !== id))
    setStatus(null)
  }

  const save = async () => {
    setStatus(null)
    setError(null)
    const parsedVizLimit = parseOptionalInt(vizLimit, 0, MAX_VIZ_NODE_LIMIT)
    if (parsedVizLimit === 'invalid') {
      setError(msg('viz_node_limit phải là số nguyên không âm (0–1.000.000).'))
      return
    }
    const parsedQueryBudget = parseOptionalInt(queryBudget, 1, MAX_QUERY_BUDGET)
    if (parsedQueryBudget === 'invalid') {
      setError(msg('query_budget phải là số nguyên dương (1–1.000.000).'))
      return
    }
    const parsedQueryDepth = parseOptionalInt(queryDepth, 1, MAX_QUERY_DEPTH)
    if (parsedQueryDepth === 'invalid') {
      setError(msg('query_depth phải là số nguyên từ 1 đến 6.'))
      return
    }
    const languages: Record<string, string> = {}
    const incompleteRows: number[] = []
    for (let i = 0; i < rows.length; i++) {
      const row = rows[i]
      const ext = row.ext.trim().replace(/^\./, '')
      const lang = row.lang.trim()
      if ((ext && !lang) || (!ext && lang)) {
        incompleteRows.push(i + 1)
        continue
      }
      if (ext && lang) languages[ext] = lang
    }
    if (incompleteRows.length > 0) {
      setError(msg('Vui lòng điền đủ cả đuôi tệp và ngôn ngữ cho dòng ánh xạ #{n} (hoặc xoá dòng trống).', { n: incompleteRows[0] }))
      return
    }
    setSaving(true)
    const targetProjectId = projectId
    const payload: GraphifyRcConfig = {
      languages,
      viz_node_limit: parsedVizLimit,
      query_budget: parsedQueryBudget,
      query_depth: parsedQueryDepth,
      demote_docs: demoteDocs
    }
    try {
      await window.nexgraph.index.writeGraphifyRc(targetProjectId, payload)
      if (!mountedRef.current || projectIdRef.current !== targetProjectId) return
      setStatus(msg('Đã lưu cấu hình dự án.'))
    } catch (e) {
      if (!mountedRef.current || projectIdRef.current !== targetProjectId) return
      setError(errorMsg(e))
    } finally {
      if (mountedRef.current && projectIdRef.current === targetProjectId) setSaving(false)
    }
  }

  return (
    <div className="graphifyrc-editor" role="region" aria-label={tr('Trình chỉnh sửa cấu hình .graphifyrc')}>
      {loading && <p className="muted small">{tr('Đang đọc cấu hình…')}</p>}
      {!loading && (
        <>
          <div className="graphifyrc-langs">
            <div className="graphifyrc-langs-head">
              <span className="small"><b>{tr('Ánh xạ đuôi tệp → ngôn ngữ')}</b></span>
              <button type="button" onClick={addRow} disabled={saving}>{tr('+ Thêm đuôi tệp')}</button>
            </div>
            {rows.length === 0 && <small className="muted">{tr('Chưa có ánh xạ tuỳ chỉnh (ví dụ: inc → php).')}</small>}
            {rows.map((row) => (
              <div key={row.id} className="row graphifyrc-lang-row">
                <input
                  type="text"
                  className="mono"
                  aria-label={tr('Đuôi tệp')}
                  placeholder="inc"
                  value={row.ext}
                  disabled={saving}
                  onChange={(e) => updateRow(row.id, 'ext', e.target.value)}
                />
                <span>→</span>
                <input
                  type="text"
                  className="mono"
                  aria-label={tr('Ngôn ngữ')}
                  placeholder="php"
                  value={row.lang}
                  disabled={saving}
                  onChange={(e) => updateRow(row.id, 'lang', e.target.value)}
                />
                <button type="button" aria-label={tr('Xoá dòng ánh xạ')} disabled={saving} onClick={() => removeRow(row.id)}>×</button>
              </div>
            ))}
          </div>
          <div className="graphifyrc-grid">
            <label className="field">
              <span>{tr('Giới hạn nút hiển thị (viz_node_limit)')}</span>
              <input type="number" min={0} max={MAX_VIZ_NODE_LIMIT} aria-label={tr('Giới hạn nút hiển thị')}
                placeholder="5000 (0 = ∞)" value={vizLimit} disabled={saving} onChange={(e) => { setVizLimit(e.target.value); setStatus(null) }} />
            </label>
            <label className="field">
              <span>{tr('Ngân sách truy vấn (query_budget)')}</span>
              <input type="number" min={1} max={MAX_QUERY_BUDGET} aria-label={tr('Ngân sách truy vấn mặc định')}
                placeholder="2000" value={queryBudget} disabled={saving} onChange={(e) => { setQueryBudget(e.target.value); setStatus(null) }} />
            </label>
            <label className="field">
              <span>{tr('Độ sâu truy vấn (query_depth)')}</span>
              <input type="number" min={1} max={MAX_QUERY_DEPTH} aria-label={tr('Độ sâu truy vấn mặc định')}
                placeholder="2" value={queryDepth} disabled={saving} onChange={(e) => { setQueryDepth(e.target.value); setStatus(null) }} />
            </label>
          </div>
          <label>
            <input type="checkbox" checked={demoteDocs} disabled={saving} onChange={(e) => { setDemoteDocs(e.target.checked); setStatus(null) }} />
            {' '}{tr('Hạ ưu tiên tài liệu khi truy vấn (demote_docs)')}
          </label>
          <div className="row">
            <button type="button" disabled={saving} onClick={() => void save()}>
              {saving ? tr('Đang lưu…') : tr('Lưu cấu hình dự án')}
            </button>
            {status && <small role="status" className="ok">{msgText(status)}</small>}
          </div>
          {error && <small role="alert" className="error">{msgText(error)}</small>}
        </>
      )}
    </div>
  )
}
