import { useEffect, useState } from 'react'
import type { TopoOrderDirection, TopoOrderResult } from '@nexgraph/contracts/graph-types'
import { tr } from '../../i18n/strings'
import { useLocale } from '../lib/locale'
import { errorMsg } from '../lib/errorText'
import { msgText, type Message } from '../lib/messages'

export type { TopoOrderDirection, TopoOrderItem, TopoOrderResult } from '@nexgraph/contracts/graph-types'
export type TopoOrderData = TopoOrderResult

interface Props {
  projectId: string
  revision?: number
  onOpenNode: (nodeId: string) => void
  onOpenCode?: (file: string, line: number) => void
  onClose?: () => void
}

/** Bảng thứ tự đọc Topo 2 chiều: Execution Order (Gốc → Lá) và Build Order (Lá → Gốc) (W3.1). */
export function TopoOrderPanel({ projectId, revision = 0, onOpenNode, onOpenCode, onClose }: Props) {
  useLocale()
  const [order, setOrder] = useState<TopoOrderDirection>('execution')
  const [data, setData] = useState<TopoOrderData | null>(null)
  const [loading, setLoading] = useState(true)
  const [error, setError] = useState<Message | null>(null)

  useEffect(() => {
    void revision
    let alive = true
    const topoOrder = window.nexgraph?.graph?.topoOrder
    if (typeof topoOrder !== 'function') {
      setLoading(false)
      setData({ order, items: [], total: 0, truncated: false, scc_count: 0 })
      return
    }
    setLoading(true)
    setError(null)
    topoOrder(projectId, order, 200)
      .then((res) => {
        if (alive) setData(res)
      })
      .catch((err: unknown) => {
        if (alive) setError(errorMsg(err))
      })
      .finally(() => {
        if (alive) setLoading(false)
      })
    return () => {
      alive = false
    }
  }, [projectId, revision, order])

  return (
    <section className="topo-panel" aria-label={tr('Thứ tự đọc Topo')}>
      <header className="topo-head">
        <div>
          <h4>{tr('Thứ tự đọc Topo')}</h4>
          <p className="muted small">
            {order === 'execution'
              ? tr('Từ điểm vào / gốc đi sâu xuống các thành phần phụ thuộc')
              : tr('Từ các thành phần lá / nền tảng dựng ngược lên gốc')}
          </p>
        </div>
        {onClose && (
          <button type="button" className="icon-btn" aria-label={tr('Đóng thứ tự đọc Topo')} onClick={onClose}>
            ×
          </button>
        )}
      </header>
      <div className="topo-toggle" role="group" aria-label={tr('Chiều thứ tự đọc')}>
        <button
          type="button"
          className={order === 'execution' ? 'active' : undefined}
          aria-pressed={order === 'execution'}
          onClick={() => setOrder('execution')}
        >
          {tr('Thực thi (Gốc → Lá)')}
        </button>
        <button
          type="button"
          className={order === 'build' ? 'active' : undefined}
          aria-pressed={order === 'build'}
          onClick={() => setOrder('build')}
        >
          {tr('Xây dựng (Lá → Gốc)')}
        </button>
      </div>
      {loading && <p className="muted small" role="status">{tr('Đang tính thứ tự đọc Topo…')}</p>}
      {error && <p role="alert" className="error small">{msgText(error)}</p>}
      {!loading && !error && data && (
        <>
          <div className="topo-meta muted small">
            <span>
              {data.truncated && typeof data.total === 'number'
                ? tr('Hiện {shown}/{total} mục', { shown: data.items.length, total: data.total })
                : tr('{n} mục', { n: data.items.length })}
            </span>
            {typeof data.scc_count === 'number' && data.scc_count > 0 && (
              <span className="topo-cycle-pill">{tr('{n} cụm vòng phụ thuộc', { n: data.scc_count })}</span>
            )}
          </div>
          {data.items.length === 0 ? (
            <p className="muted small">{tr('Chưa có nút để sắp xếp thứ tự đọc.')}</p>
          ) : (
            <ol className="topo-list">
              {data.items.map((item, idx) => (
                <li key={item.id} className={`topo-item${item.in_cycle ? ' is-cycle' : ''}`}>
                  <span className="topo-idx tabular-num">{idx + 1}</span>
                  <button
                    type="button"
                    className="link topo-item-btn"
                    style={{ paddingLeft: `${Math.min(item.depth * 10, 40)}px` }}
                    title={item.file ?? item.id}
                    onClick={() => onOpenNode(item.id)}
                  >
                    <span className="topo-label">{item.label}</span>
                    {item.in_cycle && <span className="topo-cycle-tag">{tr('vòng')}</span>}
                  </button>
                  {item.file && onOpenCode && (
                    <button
                      type="button"
                      className="link small mono"
                      aria-label={tr('Mở tệp {file}', { file: item.file })}
                      onClick={() => onOpenCode(item.file as string, 1)}
                    >
                      {tr('Mã')}
                    </button>
                  )}
                </li>
              ))}
            </ol>
          )}
        </>
      )}
    </section>
  )
}
