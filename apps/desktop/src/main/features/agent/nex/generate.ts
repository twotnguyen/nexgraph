import { NexHttpError, type NexClient, type NexPermissionRule, type NexPromptFile } from './client'

export type NexGenerateRequest = {
  system?: string
  user: string
  model?: { providerID: string; id: string }
  /** true khi gọi model miễn phí OpenCode chưa đăng nhập (`opencode/*`): đi qua `session/:id/generate` với schema `read` + `shell`. */
  freeOpencode?: boolean
  /** Ảnh đính kèm (base64 thuần + MIME): gửi qua phiên tạm `POST /api/session/:id/prompt` rồi xoá phiên. */
  images?: { mimeType: string; data: string }[]
  /** Thư mục config của sidecar để làm ấm `Location(global.config)` trước `POST /api/experimental/generate/text` (R0 §4.1). */
  configDir?: string
  signal?: AbortSignal
}

export type NexGenerateResult = {
  text: string
  inputTokens: number
  outputTokens: number
}

/**
 * Quyền tối thiểu cho phiên tạm gọi model miễn phí `opencode/*` (R0 câu 4 / ADR 0029):
 * cổng miễn phí từ chối yêu cầu thiếu schema `read`/`shell`; `POST /api/session/:id/generate`
 * chỉ chạy `llm.generate()` 1 lượt đồng bộ và KHÔNG BAO GIỜ thực thi tool.
 */
export const FREE_GENERATE_PERMISSIONS: NexPermissionRule[] = [
  { action: '*', resource: '*', effect: 'deny' },
  { action: 'read', resource: '*', effect: 'allow' },
  { action: 'shell', resource: '*', effect: 'allow' }
]

/**
 * SEC-01: Quyền cho `generateWithTempPrompt()` (`POST /api/session/:id/prompt`, phân tích ảnh W9 trên model miễn phí):
 * giữ schema `read`/`shell` cho cổng miễn phí nhưng đặt `effect: 'ask'` (TUYỆT ĐỐI KHÔNG `'allow'`) để OpenCode luôn
 * phát `permission.asked` và listener từ chối ngay, không bao giờ thực thi tool im lặng.
 */
export const FREE_PROMPT_PERMISSIONS: NexPermissionRule[] = [
  { action: '*', resource: '*', effect: 'deny' },
  { action: 'read', resource: '*', effect: 'ask' },
  { action: 'shell', resource: '*', effect: 'ask' }
]

const DENY_ALL_PERMISSIONS: NexPermissionRule[] = [
  { action: '*', resource: '*', effect: 'deny' }
]

const MIME_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp'
}

export function buildOneShotPrompt(system: string | undefined, user: string, noToolReminder = false): string {
  const parts: string[] = []
  if (system?.trim()) parts.push(system.trim())
  if (noToolReminder) parts.push('Trả lời trực tiếp bằng văn bản thuần theo đúng yêu cầu; KHÔNG gọi bất kỳ công cụ (tool) nào.')
  parts.push(user)
  return parts.join('\n\n')
}

/** B02: Ước lượng bảo thủ số token theo độ dài văn bản khi endpoint không trả trường usage/tokens thật. */
export function estimateTokens(text: string): number {
  return text.length > 0 ? Math.ceil(text.length / 4) : 0
}

export type NexGenerateClient = Pick<
  NexClient,
  'models' | 'generateText' | 'createSession' | 'sessionGenerate' | 'deleteSession' | 'prompt' | 'replyPermission' | 'interrupt' | 'subscribe'
>

/**
 * Gọi mô hình không thực thi tool qua Nex / OpenCode 2.4.1 (ADR 0029 — R2d, R0 câu 4):
 * - Nhà cung cấp trả phí / tuỳ chỉnh / Ollama (văn bản): `POST /api/experimental/generate/text`
 *   (stateless, 0 phiên trong DB, không gửi khoá `tools`), có làm ấm `Location(global.config)` và thử lại khi cold-start 404.
 * - Model miễn phí `opencode/*` (văn bản): tạo phiên tạm với `FREE_GENERATE_PERMISSIONS` → `POST /api/session/:id/generate`
 *   (1 lượt đồng bộ, không thực thi tool, không ghi lịch sử) → `DELETE /api/session/:id`.
 * - Yêu cầu kèm ảnh (W9 phân tích ảnh): tạo phiên tạm + gửi `files: [{ uri, name }]` qua `prompt` (từ chối mọi permission), rồi xoá phiên tạm.
 */
export async function nexGenerateText(client: NexGenerateClient, req: NexGenerateRequest): Promise<NexGenerateResult> {
  if (req.signal?.aborted) throw new Error('Đã huỷ gọi mô hình')

  if (req.images && req.images.length > 0) {
    return generateWithTempPrompt(client, req)
  }

  if (req.freeOpencode) {
    return generateWithTempSession(client, req)
  }

  const prompt = buildOneShotPrompt(req.system, req.user, false)
  const payload = { prompt, ...(req.model ? { model: req.model } : {}) }
  const warmQuery = req.configDir ? { directory: req.configDir } : undefined
  // R0 §4.1: `Generate.text` chạy trên Location(global.config) và không tự gọi Plugin.awaitActivation.
  // Làm ấm catalog của Location(global.config) trước, và thử lại ngắn khi plugin chưa nạp xong (cold-start 404).
  await client.models(warmQuery).catch(() => [])
  const retryDelays = [120, 250, 500, 800]
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await client.generateText(payload, req.signal)
      const rawIn = (res.tokens?.input ?? 0) + (res.tokens?.cache?.read ?? 0) + (res.tokens?.cache?.write ?? 0)
      const rawOut = (res.tokens?.output ?? 0) + (res.tokens?.reasoning ?? 0)
      return {
        text: res.text,
        inputTokens: rawIn > 0 ? rawIn : estimateTokens(prompt),
        outputTokens: rawOut > 0 ? rawOut : estimateTokens(res.text)
      }
    } catch (error) {
      if (!(error instanceof NexHttpError && error.status === 404) || attempt >= retryDelays.length) {
        throw error
      }
      await sleepAbortable(retryDelays[attempt], req.signal)
      await client.models(warmQuery).catch(() => [])
    }
  }
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error('Đã huỷ gọi mô hình'))
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer)
      reject(new Error('Đã huỷ gọi mô hình'))
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    signal?.addEventListener('abort', onAbort, { once: true })
  })
}

async function generateWithTempSession(client: NexGenerateClient, req: NexGenerateRequest): Promise<NexGenerateResult> {
  if (!req.model) throw new Error('Thiếu mô hình cho phiên tạo văn bản tạm')
  const created = await client.createSession({
    title: 'NexGraph generate',
    model: req.model,
    permissions: req.freeOpencode ? FREE_GENERATE_PERMISSIONS : DENY_ALL_PERMISSIONS
  })
  try {
    const prompt = buildOneShotPrompt(req.system, req.user, true)
    let result: Awaited<ReturnType<NexGenerateClient['sessionGenerate']>>
    try {
      result = await client.sessionGenerate(created.id, prompt, req.signal)
    } catch (error) {
      if (req.freeOpencode && error instanceof NexHttpError && (error.status === 503 || error.status === 404)) {
        await sleepAbortable(350, req.signal)
        await client.models().catch(() => [])
        result = await client.sessionGenerate(created.id, prompt, req.signal)
      } else {
        throw error
      }
    }
    const rawInput = (result.tokens?.input ?? 0) + (result.tokens?.cache?.read ?? 0) + (result.tokens?.cache?.write ?? 0)
    const rawOutput = (result.tokens?.output ?? 0) + (result.tokens?.reasoning ?? 0)
    return {
      text: result.text,
      inputTokens: rawInput > 0 ? rawInput : estimateTokens(prompt),
      outputTokens: rawOutput > 0 ? rawOutput : estimateTokens(result.text)
    }
  } finally {
    await client.deleteSession(created.id).catch(() => {})
  }
}

async function generateWithTempPrompt(client: NexGenerateClient, req: NexGenerateRequest): Promise<NexGenerateResult> {
  if (!req.model) throw new Error('Thiếu mô hình cho phiên phân tích ảnh')
  const created = await client.createSession({
    title: 'NexGraph vision generate',
    model: req.model,
    permissions: req.freeOpencode ? FREE_PROMPT_PERMISSIONS : DENY_ALL_PERMISSIONS
  })
  const files: NexPromptFile[] = (req.images ?? []).map((img, i) => ({
    uri: `data:${img.mimeType};base64,${img.data.replace(/\s+/g, '')}`,
    name: `image-${i + 1}.${MIME_EXT[img.mimeType] ?? 'png'}`
  }))
  let text = ''
  let inputTokens = 0
  let outputTokens = 0
  let unsubscribe: () => void = () => {}
  let abortReject: (() => void) | null = null
  const onAbort = () => {
    void client.interrupt(created.id).catch(() => {})
    abortReject?.()
  }
  req.signal?.addEventListener('abort', onAbort, { once: true })
  try {
    const done = new Promise<void>((resolve, reject) => {
      abortReject = () => reject(new Error('Đã huỷ phân tích ảnh'))
      unsubscribe = client.subscribe((event) => {
        const data = event.data ?? {}
        if (event.type === 'permission.asked' && data.sessionID === created.id && typeof data.id === 'string') {
          void client.replyPermission(created.id, data.id, 'reject', 'Không cho phép gọi công cụ trong chế độ phân tích ngữ nghĩa.').catch(() => {})
          return
        }
        if (data.sessionID !== created.id) return
        if (event.type === 'session.text.delta' && typeof data.delta === 'string') {
          text += data.delta
        } else if (event.type === 'session.step.ended' && data.tokens && typeof data.tokens === 'object') {
          const t = data.tokens as Record<string, unknown>
          const cache = t.cache && typeof t.cache === 'object' ? t.cache as Record<string, unknown> : {}
          inputTokens += Number(t.input ?? 0) + Number(cache.read ?? 0) + Number(cache.write ?? 0)
          outputTokens += Number(t.output ?? 0) + Number(t.reasoning ?? 0)
        } else if (event.type === 'session.execution.succeeded') {
          resolve()
        } else if (event.type === 'session.execution.failed' || event.type === 'session.error') {
          const err = data.error
          const msg = typeof err === 'string' ? err : err && typeof err === 'object' && typeof (err as { message?: unknown }).message === 'string'
            ? (err as { message: string }).message : 'Model trả lỗi khi phân tích ảnh'
          reject(new Error(msg))
        } else if (event.type === 'session.execution.interrupted') {
          reject(new Error('Đã huỷ phân tích ảnh'))
        }
      })
    })
    const prompt = buildOneShotPrompt(req.system, req.user, true)
    await client.prompt(created.id, prompt, files)
    await done
    return {
      text,
      inputTokens: inputTokens > 0 ? inputTokens : estimateTokens(prompt),
      outputTokens: outputTokens > 0 ? outputTokens : estimateTokens(text)
    }
  } finally {
    req.signal?.removeEventListener('abort', onAbort)
    unsubscribe()
    await client.deleteSession(created.id).catch(() => {})
  }
}
