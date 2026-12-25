import { useEffect, useRef, useState } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { formatNumber } from '../../shared/lib/locale'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { createDiffEditor, languageFor } from '../editor/monaco'
import type { AgentPreviewRequest } from './agentPanelModel'
import type { AgentInspection } from './useAgentWorkbench'

export function TaskInspector({ inspection, onPreview }: { inspection: AgentInspection; onPreview?: (request: AgentPreviewRequest) => void }) {
  const element = useRef<HTMLDivElement>(null)
  const [copied, setCopied] = useState<Message>('')
  const [pagedText, setPagedText] = useState<string | null>(null)
  const [nextOffset, setNextOffset] = useState<number | null>(inspection.nextOffset ?? null)
  const [loadingMore, setLoadingMore] = useState(false)
  const [loadError, setLoadError] = useState<Message | null>(null)
  const [imageRevoked, setImageRevoked] = useState(false)

  const before = inspection.before
  const after = inspection.after
  const diff = before !== undefined && after !== undefined
  const activeText = pagedText ?? inspection.text ?? ''

  useEffect(() => {
    void inspection.id
    void inspection.text
    void inspection.imageUrl
    setPagedText(null)
    setNextOffset(inspection.nextOffset ?? null)
    setLoadingMore(false)
    setLoadError(null)
    setImageRevoked(false)
  }, [inspection.id, inspection.text, inspection.nextOffset, inspection.imageUrl])

  useEffect(() => {
    const imgUrl = inspection.imageUrl
    return () => {
      if (imgUrl?.startsWith('blob:') && typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function') {
        URL.revokeObjectURL(imgUrl)
      }
    }
  }, [inspection.imageUrl])

  useEffect(() => {
    if (!element.current || before === undefined || after === undefined) return
    const editor = createDiffEditor(element.current, { before, after, language: languageFor(inspection.file ?? '') })
    return () => editor.dispose()
  }, [before, after, inspection.file])

  const loadMoreArtifact = async () => {
    if (!inspection.artifactId || nextOffset === null || loadingMore || !inspection.onReadArtifact) return
    setLoadingMore(true)
    setLoadError(null)
    try {
      const page = await inspection.onReadArtifact(inspection.artifactId, nextOffset)
      setPagedText((cur) => `${cur ?? inspection.text ?? ''}\n${page.text}`)
      setNextOffset(page.nextOffset)
    } catch (err) {
      setLoadError(errorMsg(err))
    } finally {
      setLoadingMore(false)
    }
  }

  return (
    <section className="agent-inspector" aria-label={inspection.title}>
      <header>
        <strong>{inspection.title}</strong>
        {typeof inspection.hiddenBytes === 'number' && inspection.hiddenBytes > 0 && (
          <span className="muted">
            {tr('Đã ẩn {bytes} byte', { bytes: formatNumber(inspection.hiddenBytes) })}
          </span>
        )}
        <span role="status">{msgText(copied)}</span>
        {inspection.artifactId && nextOffset !== null && inspection.onReadArtifact && (
          <button type="button" disabled={loadingMore} onClick={() => { void loadMoreArtifact() }}>
            {loadingMore ? tr('Đang tải…') : tr('Mở đoạn ẩn')}
          </button>
        )}
        {onPreview && (
          <button
            type="button"
            onClick={() => onPreview({
              kind: inspection.imageUrl ? 'image' : diff ? 'diff' : 'document',
              file: inspection.file ?? inspection.title,
              title: inspection.title,
              ...(inspection.imageUrl
                ? { imageUrl: inspection.imageUrl }
                : diff
                  ? { before, after }
                  : { text: activeText })
            })}
          >
            {tr('Xem trước')}
          </button>
        )}
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard.writeText(after ?? activeText)
              .then(() => setCopied(msg('Đã sao chép')))
              .catch(() => setCopied(msg('Không truy cập được clipboard')))
          }}
        >
          {tr('Sao chép')}
        </button>
      </header>
      {loadError && <p role="alert" className="error">{msgText(loadError)}</p>}
      {inspection.imageUrl && !imageRevoked ? (
        <div className="agent-inspector-image">
          <img
            src={inspection.imageUrl}
            alt={inspection.title}
            onError={() => setImageRevoked(true)}
          />
        </div>
      ) : diff ? (
        <div ref={element} className="agent-inspector-diff" />
      ) : (
        <pre tabIndex={0}>{activeText}</pre>
      )}
    </section>
  )
}
