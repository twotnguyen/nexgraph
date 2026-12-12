import type { SemanticProvider } from '@nexgraph/contracts/graph-types'
import { classifyProvider, type AccountService } from '../agent/accounts'
import { AgentError } from '../agent/session'
import type { CompleteFn } from './semantic-runner'

const VALID_SEMANTIC_PROVIDERS = new Set<SemanticProvider>(['openai_compat', 'anthropic', 'gemini'])

export function normalizeSemanticProvider(raw: unknown): SemanticProvider | null {
  return typeof raw === 'string' && VALID_SEMANTIC_PROVIDERS.has(raw as SemanticProvider)
    ? (raw as SemanticProvider)
    : null
}

/** Suy giao thức REST đường B phù hợp nhất từ model đang chọn (1B: OpenAI-compat / Anthropic / Gemini). */
export function inferredDirectProvider(a: AccountService): SemanticProvider | null {
  const sel = a.getSelectedModel()
  if (!sel) return null
  return classifyProvider(sel.provider).directProvider
}

function selected(a: AccountService): { provider: string; id: string } {
  const sel = a.getSelectedModel()
  const model = sel && a.modelRuntime.getModel(sel.provider, sel.id)
  if (!sel || !model) throw new AgentError('ai_not_configured', 'Chưa chọn model AI. Hãy chọn trong Cài đặt.')
  return sel
}

/** Tên hiển thị của model đang chọn (cho hộp thoại đồng ý và `model_label`). */
export function selectedModelLabel(a: AccountService): string {
  const m = selected(a)
  return `${m.provider} / ${m.id}`
}

/**
 * Đường A (ADR 0029 — R2d): gọi model đang chọn qua Nex (OpenCode 2.4.1), không thực thi tool.
 * - Nhà cung cấp trả phí / tuỳ chỉnh / Ollama: `POST /api/experimental/generate/text` (stateless, có warm-up cold-start).
 * - Model miễn phí OpenCode (`opencode/*`): phiên tạm `POST /api/session/:id/generate` rồi xoá phiên.
 * - Chunk kèm ảnh: phiên tạm `POST /api/session/:id/prompt` với `files: [{ uri, name }]` (từ chối mọi tool) rồi xoá phiên.
 */
export const nexComplete = (a: AccountService): CompleteFn => async (chunk, signal) => {
  const images = chunk.images?.length
    ? chunk.images.map((data, i) => ({ data, mimeType: chunk.image_types?.[i] ?? 'image/png' }))
    : undefined
  return a.generateOneShot({
    system: chunk.system,
    user: chunk.user,
    ...(images ? { images } : {}),
    signal
  })
}

/** Đường B (1B): base_url/key/model/provider cho 3 REST adapters thuần urllib (`openai_compat` | `anthropic` | `gemini`). */
export function directTransport(
  a: AccountService,
  preferredProvider?: SemanticProvider | null
): Promise<{ kind: 'direct'; base_url: string; api_key: string; model: string; provider: SemanticProvider }> {
  return a.directTransportConfig(preferredProvider)
}
