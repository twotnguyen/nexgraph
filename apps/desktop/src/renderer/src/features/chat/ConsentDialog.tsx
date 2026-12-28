import { useEffect, useRef } from 'react'
import { createPortal } from 'react-dom'
import type { AiConsentTarget } from '@nexgraph/contracts/agent-types'
import { tr, vi } from '../../i18n/strings'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../shared/lib/escapeStack'

const FOCUSABLE_SELECTOR =
  'button:not(:disabled), [href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex]:not([tabindex="-1"])'

const isFreeOpencodeTarget = (target: AiConsentTarget): boolean =>
  Boolean(target.freeTier) || target.baseUrl === 'nex-free:opencode' || (target.provider === 'opencode' && target.accountId === 'opencode-free')

export function ConsentDialog({ project, target, model, onOk, onCancel }: {
  project: string; target: AiConsentTarget; model: string; onOk: () => void; onCancel: () => void
}) {
  const freeTier = isFreeOpencodeTarget(target)
  const dialogRef = useRef<HTMLDivElement>(null)

  useEscapeLayer(ESCAPE_PRIORITY.DIALOG, true, onCancel)

  // GUI-08: gắn cờ trên body để che phủ và vô hiệu hoá tương tác `<webview>` phía sau hộp thoại đồng ý AI.
  useEffect(() => {
    document.body.dataset.modalOpen = 'true'
    return () => { delete document.body.dataset.modalOpen }
  }, [])

  // A11y: chuyển tiêu điểm vào hộp thoại khi mở, giữ vòng Focus Trap Tab/Shift+Tab và trả tiêu điểm khi đóng.
  useEffect(() => {
    const prev = document.activeElement instanceof HTMLElement ? document.activeElement : null
    dialogRef.current?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR)?.focus()
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || !dialogRef.current) return
      const focusables = [...dialogRef.current.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR)]
      if (focusables.length === 0) return
      const first = focusables[0]
      const last = focusables[focusables.length - 1]
      const active = document.activeElement
      if (event.shiftKey) {
        if (active === first || !dialogRef.current.contains(active)) {
          event.preventDefault()
          last.focus()
        }
      } else if (active === last || !dialogRef.current.contains(active)) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => {
      window.removeEventListener('keydown', onKeyDown)
      if (prev?.isConnected) prev.focus()
    }
  }, [])

  const modal = (
    <div className="modal-backdrop modal-backdrop--elevated">
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-label={vi.chat.consentTitle} className="modal">
        <h2>{vi.chat.consentTitle}</h2>
        {freeTier ? (
          <>
            <p>{tr('Câu hỏi, ngữ cảnh đồ thị và nội dung tệp mà trợ lý đọc trong dự án {project} sẽ được gửi tới dịch vụ model miễn phí của OpenCode (OpenCode Console, model {model}) theo Điều khoản sử dụng và Chính sách quyền riêng tư của OpenCode cùng nhà cung cấp mô hình phía sau.', { project, model })}</p>
            <p className="muted small" role="note">{tr('Cảnh báo quyền riêng tư: các model miễn phí của OpenCode có thể lưu trữ và sử dụng nội dung gửi lên để cải thiện mô hình. Không gửi mã nguồn bí mật, khoá truy cập hoặc dữ liệu nhạy cảm lên model miễn phí — hãy chuyển sang tài khoản API trả phí hoặc Ollama chạy trên máy.')}</p>
          </>
        ) : (
          <p>{target.baseUrl.startsWith('nex-account:')
            ? tr('Câu hỏi, ngữ cảnh đồ thị và nội dung tệp mà trợ lý đọc trong dự án {project} có thể được gửi tới tài khoản {provider} đã đăng nhập trong OpenCode / Nex (model {model}). OpenCode gửi bằng tài khoản đó, không qua khoá API của NexGraph.', { project, provider: target.provider, model })
            : vi.chat.consentBody(project, target.provider, target.baseUrl, model)}</p>
        )}
        <footer>
          <button type="button" onClick={onCancel}>{vi.chat.consentCancel}</button>
          <button type="button" className="primary" onClick={onOk}>{vi.chat.consentOk}</button>
        </footer>
      </div>
    </div>
  )

  return typeof document !== 'undefined' && document.body ? createPortal(modal, document.body) : modal
}
