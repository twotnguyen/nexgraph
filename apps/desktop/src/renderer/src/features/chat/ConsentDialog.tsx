import type { AiConsentTarget } from '@nexgraph/contracts/agent-types'
import { tr, vi } from '../../i18n/strings'

export function ConsentDialog({ project, target, model, onOk, onCancel }: {
  project: string; target: AiConsentTarget; model: string; onOk: () => void; onCancel: () => void
}) {
  return (
    <div className="modal-backdrop">
      <div role="dialog" aria-modal="true" aria-label={vi.chat.consentTitle} className="modal">
        <h2>{vi.chat.consentTitle}</h2>
        <p>{target.runtime === 'nex' && target.baseUrl.startsWith('nex-account:')
          ? tr('Câu hỏi, ngữ cảnh đồ thị và nội dung tệp mà trợ lý đọc trong dự án {project} có thể được gửi tới tài khoản {provider} đã đăng nhập trong Nex (model {model}). Nex gửi bằng tài khoản đó, không qua khoá API của NexGraph.', { project, provider: target.provider, model })
          : vi.chat.consentBody(project, target.provider, target.baseUrl, model)}</p>
        <footer>
          <button type="button" onClick={onCancel}>{vi.chat.consentCancel}</button>
          <button type="button" className="primary" onClick={onOk}>{vi.chat.consentOk}</button>
        </footer>
      </div>
    </div>
  )
}
