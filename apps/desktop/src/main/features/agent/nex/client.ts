/** Quy tắc quyền cho phiên OpenCode (`permissions`). */
export type NexPermissionRule = { action: string; resource: string; effect: 'allow' | 'deny' | 'ask' }

/** Trường câu hỏi từ `Form.Service` của OpenCode 2.6.7 (`question.ts` / `G049`). */
export type NexFormField = {
  key: string
  title?: string
  description?: string
  type: string
  options?: Array<{ value: string; label: string; description?: string }>
  custom?: boolean
  required?: boolean
}

/** Yêu cầu phiếu hỏi cấu trúc do OpenCode 2.6.7 phát qua SSE `form.created` (`G049`). */
export type NexFormRequest = {
  id: string
  sessionID: string
  title?: string
  description?: string
  metadata?: Record<string, unknown>
  fields: NexFormField[]
}

/** Tệp đính kèm (ảnh data URL hoặc file://) gửi qua `POST /api/session/:id/prompt`. */
export type NexPromptFile = { uri: string; name: string }

/** Trạng thái kết nối của một MCP server trong sidecar (`GET /api/mcp`). */
export type NexMcpServer = { name: string; status: string; error?: string }

/** Metadata phiên OpenCode (`GET /api/session`, `GET /api/session/:id`, `POST /api/session/:id/fork`). */
export type NexSessionInfo = {
  id: string
  title?: string
  fork?: { sessionID: string; boundary?: unknown }
  tokens?: Record<string, unknown>
}

/** Thông báo huỷ yêu cầu MCP theo chuẩn JSON-RPC 2.0 (`notifications/cancelled`, K11 / `zed@344bcda06a`). */
export type McpCancelledNotification = {
  jsonrpc: '2.0'
  method: 'notifications/cancelled'
  params: {
    requestId: string
    reason: string
  }
}

export function buildMcpCancelledNotification(requestId: string, reason = 'cancelled'): McpCancelledNotification {
  return {
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId, reason }
  }
}

export type NexSubscribeOptions = {
  /** Gọi khi luồng SSE bị ngắt; luôn khẳng định không tự phát lại lệnh ghi (`replayWritesAllowed: false`). */
  onDisconnect?: (info: { reason: string; replayWritesAllowed: false }) => void
  /** Gọi khi SSE nối lại thành công sau khi từng bị ngắt để caller lấy lại trạng thái server. */
  onReconnect?: () => void
}

/** Sự kiện SSE của Nex; `type` là tên sự kiện, `data` là payload (đã bóc envelope). */
export type NexEvent = { type: string; data?: Record<string, unknown> }

/** Integration (nhà cung cấp đăng nhập) do sidecar Nex trả về. Chỉ giữ trường giao diện cần. */
export type NexIntegrationMethod = {
  id?: string
  type: 'key' | 'env' | 'oauth' | 'command' | 'external'
  label?: string
  names?: string[]
  command?: string[]
  form?: { key: string; title?: string; type?: string; required?: boolean; hidden?: boolean; options?: { value: string; label: string }[]; when?: { key: string; op: string; value: string }[] }[]
}
export type NexIntegrationConnection = {
  type: 'credential' | 'env'
  id?: string
  label?: string
  name?: string
  method?: 'key' | 'oauth' | 'external'
  status?: { status: 'needs_auth'; message: string; url?: string }
}
export type NexIntegration = {
  id: string
  name: string
  methods: NexIntegrationMethod[]
  connections: NexIntegrationConnection[]
}

/** Model của sidecar; giữ metadata năng lực/giới hạn/đơn giá — KHÔNG giữ `settings`/`headers`/`body` vì phản hồi đó có thể chứa API key đã resolve. */
export type NexModelEntry = {
  providerID: string
  id: string
  name?: string
  limit?: { context: number; input?: number; output: number }
  capabilities?: { input: string[]; tools: boolean; reasoning?: boolean }
  cost?: { input: number; output: number }
}

/** Kết quả sinh văn bản đồng bộ từ `POST /api/session/:id/generate`. */
export type NexSessionGenerateResult = {
  text: string
  tokens?: {
    input: number
    output: number
    reasoning?: number
    cache?: { read: number; write: number }
  }
  cost?: number
}

/** Lần đăng nhập OAuth/device do sidecar bắt đầu. */
export type NexOAuthAttempt = {
  attemptID: string
  url: string
  instructions?: string
  mode?: 'auto' | 'code'
  paste?: boolean
}

export type NexAttemptState = {
  status: 'pending' | 'complete' | 'failed' | 'expired'
  message?: string
}


export type NexClientOptions = {
  /** Chuỗi hoặc getter: sidecar khởi động lại thì URL/mật khẩu đổi, client phải đọc lại mỗi request. */
  baseUrl: string | (() => string)
  secret: string | (() => string)
  fetchImpl?: typeof fetch
  /** Thời gian chờ trước khi nối lại SSE sau lỗi mạng. */
  reconnectDelayMs?: number
}

export class NexHttpError extends Error {
  constructor(public readonly status: number, message: string, public readonly body?: string) {
    super(message)
    this.name = 'NexHttpError'
  }
}

const basic = (password: string): string => `Basic ${Buffer.from(`opencode:${password}`).toString('base64')}`

/**
 * Client HTTP + SSE tới tiến trình Nex (OpenCode). Không log body request/response:
 * một số endpoint của OpenCode trả nguyên văn API key provider (spike A2 §7).
 */
export class NexClient {
  private readonly fetchImpl: typeof fetch
  private readonly reconnectDelayMs: number

  constructor(private readonly o: NexClientOptions) {
    this.fetchImpl = o.fetchImpl ?? fetch
    this.reconnectDelayMs = o.reconnectDelayMs ?? 1_000
  }

  private get baseUrl(): string { return typeof this.o.baseUrl === 'function' ? this.o.baseUrl() : this.o.baseUrl }
  private get password(): string { return typeof this.o.secret === 'function' ? this.o.secret() : this.o.secret }

  private async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const response = await this.fetchImpl(`${this.baseUrl}${path}`, {
      ...init,
      headers: { Authorization: basic(this.password), 'Content-Type': 'application/json', ...(init.headers ?? {}) }
    })
    if (!response.ok) {
      // Thân lỗi chỉ để phân loại ở tầng trên (đã che key khi hiển thị), không log.
      const body = await response.text().then((t) => t.slice(0, 4096)).catch(() => '')
      throw new NexHttpError(response.status, `Nex trả lỗi HTTP ${response.status} cho ${path.split('?')[0]}`, body || undefined)
    }
    if (response.status === 204) return undefined as T
    const body = (await response.json()) as { data?: T } | T
    return body && typeof body === 'object' && 'data' in (body as Record<string, unknown>)
      ? (body as { data: T }).data
      : (body as T)
  }

  async info(): Promise<Record<string, unknown>> {
    return this.request('/api/info')
  }

  async listSessions(query?: { directory?: string; limit?: number; order?: 'asc' | 'desc' }): Promise<NexSessionInfo[]> {
    const params = new URLSearchParams()
    if (query?.directory) params.set('directory', query.directory)
    if (query?.limit !== undefined) params.set('limit', String(query.limit))
    if (query?.order) params.set('order', query.order)
    const suffix = params.size ? `?${params.toString()}` : ''
    const raw = await this.request<unknown>(`/api/session${suffix}`)
    return Array.isArray(raw) ? (raw as NexSessionInfo[]) : []
  }

  async getSession(sessionId: string): Promise<NexSessionInfo> {
    return this.request(`/api/session/${encodeURIComponent(sessionId)}`)
  }

  async createSession(input: {
    title?: string
    model: { providerID: string; id: string }
    permissions?: NexPermissionRule[]
  }): Promise<{ id: string }> {
    return this.request('/api/session', { method: 'POST', body: JSON.stringify(input) })
  }

  async patchSession(sessionId: string, body: {
    title?: string
    permissions?: NexPermissionRule[]
    archived?: boolean
  }): Promise<void> {
    await this.request(`/api/session/${encodeURIComponent(sessionId)}`, { method: 'PATCH', body: JSON.stringify(body) })
  }

  async deleteSession(sessionId: string): Promise<void> {
    await this.request(`/api/session/${encodeURIComponent(sessionId)}`, { method: 'DELETE' })
  }

  async forkSession(sessionId: string, input: { before?: string } = {}): Promise<NexSessionInfo> {
    return this.request(`/api/session/${encodeURIComponent(sessionId)}/fork`, {
      method: 'POST', body: JSON.stringify(input)
    })
  }

  async setEnvironment(sessionId: string, env: Record<string, string>): Promise<void> {
    await this.request(`/api/session/${encodeURIComponent(sessionId)}/environment`, {
      method: 'PUT', body: JSON.stringify({ environment: env })
    })
  }

  async prompt(sessionId: string, text: string, files?: NexPromptFile[]): Promise<void> {
    await this.request(`/api/session/${encodeURIComponent(sessionId)}/prompt`, {
      method: 'POST',
      body: JSON.stringify(files?.length ? { text, files } : { text })
    })
  }

  async interrupt(sessionId: string): Promise<unknown> {
    return this.request<{ interrupted?: boolean } | undefined>(`/api/session/${encodeURIComponent(sessionId)}/interrupt`, { method: 'POST' })
  }

  async setModel(sessionId: string, model: { providerID: string; id: string }): Promise<void> {
    await this.request(`/api/session/${encodeURIComponent(sessionId)}/model`, { method: 'POST', body: JSON.stringify({ model }) })
  }

  async replyPermission(sessionId: string, requestId: string, decision: 'once' | 'reject', message?: string): Promise<void> {
    await this.request(`/api/session/${encodeURIComponent(sessionId)}/permission/${encodeURIComponent(requestId)}/reply`, {
      method: 'POST', body: JSON.stringify(decision === 'reject' && message ? { decision, message } : { decision })
    })
  }

  /** Danh sách phiếu hỏi đang mở của phiên (`GET /api/session/:id/form`, OpenCode 2.6.7 / `G049`). */
  async listForms(sessionId: string): Promise<NexFormRequest[]> {
    const raw = await this.request<unknown>(`/api/session/${encodeURIComponent(sessionId)}/form`)
    return Array.isArray(raw) ? (raw as NexFormRequest[]) : []
  }

  /** Đọc chi tiết một phiếu hỏi đang mở (`GET /api/session/:id/form/:formID`). */
  async getForm(sessionId: string, formId: string): Promise<NexFormRequest> {
    return this.request(`/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}`)
  }

  /** Gửi câu trả lời phiếu hỏi (`POST /api/session/:id/form/:formID/reply`, tuyệt đối không cấp quyền ghi). */
  async replyForm(sessionId: string, formId: string, answer: Record<string, string | string[]>): Promise<void> {
    await this.request(`/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}/reply`, {
      method: 'POST',
      body: JSON.stringify({ answer })
    })
  }

  /**
   * Huỷ phiếu hỏi (`DELETE /api/session/:id/form/:formID`):
   * - Kèm `message` khác rỗng (`?message=...`): OpenCode trả `ToolFailure` để model tự điều chỉnh.
   * - Không kèm `message`: OpenCode huỷ im lặng bằng `CancelledError` (kết thúc bước sạch không nhét lỗi giả).
   */
  async cancelForm(sessionId: string, formId: string, message?: string): Promise<void> {
    const clean = typeof message === 'string' ? message.trim() : ''
    const suffix = clean ? `?${new URLSearchParams({ message: clean }).toString()}` : ''
    await this.request(`/api/session/${encodeURIComponent(sessionId)}/form/${encodeURIComponent(formId)}${suffix}`, {
      method: 'DELETE'
    })
  }

  async messages(sessionId: string, query?: { limit?: number; order?: 'asc' | 'desc'; type?: string; cursor?: string }): Promise<unknown[]> {
    const params = new URLSearchParams()
    if (query?.limit !== undefined) params.set('limit', String(query.limit))
    if (query?.order) params.set('order', query.order)
    if (query?.type) params.set('type', query.type)
    if (query?.cursor) params.set('cursor', query.cursor)
    const suffix = params.size ? `?${params.toString()}` : ''
    const raw = await this.request<unknown>(`/api/session/${encodeURIComponent(sessionId)}/message${suffix}`)
    return Array.isArray(raw) ? raw : []
  }

  /** Danh sách integration + phương thức đăng nhập + kết nối hiện có. */
  async integrations(): Promise<NexIntegration[]> {
    const raw = await this.request<unknown>('/api/integration')
    return Array.isArray(raw) ? (raw as NexIntegration[]) : []
  }

  /** Trạng thái các MCP server của sidecar (`GET /api/mcp`). */
  async mcpServers(directory?: string): Promise<NexMcpServer[]> {
    const suffix = directory ? `?${new URLSearchParams({ 'location[directory]': directory }).toString()}` : ''
    const raw = await this.request<unknown>(`/api/mcp${suffix}`)
    if (!Array.isArray(raw)) return []
    return raw.flatMap((item): NexMcpServer[] => {
      if (!item || typeof item !== 'object') return []
      const row = item as Record<string, unknown>
      if (typeof row.name !== 'string') return []
      const st = row.status && typeof row.status === 'object' ? row.status as Record<string, unknown> : null
      const status = typeof st?.status === 'string' ? st.status : typeof row.status === 'string' ? row.status : 'unknown'
      const error = typeof st?.error === 'string' ? st.error : undefined
      return [{ name: row.name, status, ...(error ? { error } : {}) }]
    })
  }

  /**
   * Model của sidecar. Phản hồi thật chứa `settings.apiKey` (đã resolve từ `{env:…}`), nên chỉ
   * giữ trường an toàn (`providerID`, `id`, `name`, `limit`, `capabilities`, `cost`);
   * KHÔNG trả `settings`/`headers`/`body` ra ngoài và TUYỆT ĐỐI KHÔNG log.
   */
  async models(query?: { directory?: string; types?: string }): Promise<NexModelEntry[]> {
    const params = new URLSearchParams()
    // OpenCode 2.4.1 LocationMiddleware đọc `location[directory]` (packages/server/src/location.ts:60).
    if (query?.directory) params.set('location[directory]', query.directory)
    if (query?.types) params.set('types', query.types)
    const suffix = params.size ? `?${params.toString()}` : ''
    const raw = await this.request<unknown>(`/api/model${suffix}`)
    if (!Array.isArray(raw)) return []
    return raw.flatMap((item): NexModelEntry[] => {
      if (!item || typeof item !== 'object') return []
      const value = item as Record<string, unknown>
      if (typeof value.providerID !== 'string' || typeof value.id !== 'string') return []
      const entry: NexModelEntry = {
        providerID: value.providerID,
        id: value.id,
        ...(typeof value.name === 'string' ? { name: value.name } : {})
      }
      if (value.limit && typeof value.limit === 'object') {
        const lim = value.limit as Record<string, unknown>
        const context = typeof lim.context === 'number' && Number.isFinite(lim.context) && lim.context > 0 ? lim.context : 0
        const output = typeof lim.output === 'number' && Number.isFinite(lim.output) && lim.output > 0 ? lim.output : 0
        const input = typeof lim.input === 'number' && Number.isFinite(lim.input) && lim.input > 0 ? lim.input : undefined
        if (context > 0) entry.limit = { context, output, ...(input !== undefined ? { input } : {}) }
      }
      const cap = value.capabilities && typeof value.capabilities === 'object' ? value.capabilities as Record<string, unknown> : null
      const mod = value.modalities && typeof value.modalities === 'object' ? value.modalities as Record<string, unknown> : null
      if (cap || mod) {
        const rawInput = Array.isArray(cap?.input) ? cap.input : Array.isArray(mod?.input) ? mod.input : ['text']
        const input = rawInput.filter((x): x is string => typeof x === 'string')
        const rawTools = cap?.tools
        const tools = typeof rawTools === 'boolean' ? rawTools
          : rawTools && typeof rawTools === 'object' ? (rawTools as { supported?: unknown }).supported !== false : true
        const rawReasoning = cap?.reasoning
        const reasoning = typeof rawReasoning === 'boolean' ? rawReasoning
          : rawReasoning && typeof rawReasoning === 'object' ? (rawReasoning as { supported?: unknown }).supported === true : undefined
        entry.capabilities = { input: input.length ? input : ['text'], tools, ...(reasoning !== undefined ? { reasoning } : {}) }
      }
      if (Array.isArray(value.cost)) {
        if (value.cost.length === 0) {
          if (value.providerID === 'opencode') entry.cost = { input: 0, output: 0 }
        } else {
          const base = value.cost.find((row) => row && typeof row === 'object' && !('tier' in row && row.tier)) ?? value.cost[0]
          if (base && typeof base === 'object') {
            const b = base as Record<string, unknown>
            if (typeof b.input === 'number' && Number.isFinite(b.input) && typeof b.output === 'number' && Number.isFinite(b.output)) {
              entry.cost = { input: b.input, output: b.output }
            }
          }
        }
      } else if (value.cost && typeof value.cost === 'object') {
        const c = value.cost as Record<string, unknown>
        const textCost = c.text && typeof c.text === 'object' ? c.text as Record<string, unknown> : null
        const input = typeof c.input === 'number' ? c.input
          : textCost?.input && typeof textCost.input === 'object' && typeof (textCost.input as { price?: unknown }).price === 'number'
            ? (textCost.input as { price: number }).price : undefined
        const output = typeof c.output === 'number' ? c.output
          : textCost?.output && typeof textCost.output === 'object' && typeof (textCost.output as { price?: unknown }).price === 'number'
            ? (textCost.output as { price: number }).price : undefined
        if (typeof input === 'number' && Number.isFinite(input) && typeof output === 'number' && Number.isFinite(output)) {
          entry.cost = { input, output }
        }
      }
      return [entry]
    })
  }

  /** Model mặc định do sidecar đề xuất (`GET /api/model/default`; khi chưa đăng nhập ưu tiên model miễn phí). */
  async defaultModel(): Promise<{ providerID: string; id: string } | null> {
    try {
      const raw = await this.request<unknown>('/api/model/default')
      if (!raw || typeof raw !== 'object') return null
      const value = raw as Record<string, unknown>
      if (typeof value.providerID === 'string' && typeof value.id === 'string') {
        return { providerID: value.providerID, id: value.id }
      }
      return null
    } catch {
      return null
    }
  }

  /** Sinh văn bản không phiên, không bật tool (`POST /api/experimental/generate/text`). */
  async generateText(
    input: { prompt: string; model?: { providerID: string; id: string } },
    signal?: AbortSignal
  ): Promise<{ text: string; tokens?: { input?: number; output?: number; reasoning?: number; cache?: { read?: number; write?: number } } }> {
    const raw = await this.request<Record<string, unknown>>('/api/experimental/generate/text', {
      method: 'POST',
      body: JSON.stringify(input),
      ...(signal ? { signal } : {})
    })
    const text = typeof raw?.text === 'string' ? raw.text : ''
    const usage = raw?.tokens && typeof raw.tokens === 'object' ? raw.tokens as Record<string, unknown>
      : raw?.usage && typeof raw.usage === 'object' ? raw.usage as Record<string, unknown>
        : null
    if (!usage) return { text }
    const num = (value: unknown): number | undefined =>
      typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
    const cacheRaw = usage.cache && typeof usage.cache === 'object' ? usage.cache as Record<string, unknown> : null
    const cache = cacheRaw && (num(cacheRaw.read) !== undefined || num(cacheRaw.write) !== undefined)
      ? { read: num(cacheRaw.read) ?? 0, write: num(cacheRaw.write) ?? 0 }
      : undefined
    const inputCount = num(usage.input) ?? num(usage.input_tokens) ?? num(usage.prompt_tokens)
    const outputCount = num(usage.output) ?? num(usage.output_tokens) ?? num(usage.completion_tokens)
    const reasoning = num(usage.reasoning)
    if (inputCount === undefined && outputCount === undefined && reasoning === undefined && !cache) {
      return { text }
    }
    return {
      text,
      tokens: {
        ...(inputCount !== undefined ? { input: inputCount } : {}),
        ...(outputCount !== undefined ? { output: outputCount } : {}),
        ...(reasoning !== undefined ? { reasoning } : {}),
        ...(cache ? { cache } : {})
      }
    }
  }

  /** Sinh văn bản 1 lượt trong phiên mà không thực thi tool, không ghi lịch sử (`POST /api/session/:id/generate`). */
  async sessionGenerate(
    sessionId: string,
    prompt: string,
    signal?: AbortSignal
  ): Promise<NexSessionGenerateResult> {
    const raw = await this.request<Record<string, unknown>>(`/api/session/${encodeURIComponent(sessionId)}/generate`, {
      method: 'POST',
      body: JSON.stringify({ prompt }),
      ...(signal ? { signal } : {})
    })
    const tokens = raw?.tokens && typeof raw.tokens === 'object' ? raw.tokens as NexSessionGenerateResult['tokens'] : undefined
    return {
      text: typeof raw?.text === 'string' ? raw.text : '',
      ...(tokens ? { tokens } : {}),
      ...(typeof raw?.cost === 'number' ? { cost: raw.cost } : {})
    }
  }

  async connectOAuth(integrationId: string, methodID: string, answer?: Record<string, unknown>): Promise<NexOAuthAttempt> {
    return this.request(`/api/integration/${encodeURIComponent(integrationId)}/connect/oauth`, {
      method: 'POST', body: JSON.stringify({ methodID, ...(answer ? { answer } : {}) })
    })
  }

  async oauthStatus(integrationId: string, attemptID: string): Promise<NexAttemptState> {
    return this.request(`/api/integration/${encodeURIComponent(integrationId)}/connect/oauth/${encodeURIComponent(attemptID)}`)
  }

  async completeOAuth(integrationId: string, attemptID: string, code?: string): Promise<void> {
    await this.request(`/api/integration/${encodeURIComponent(integrationId)}/connect/oauth/${encodeURIComponent(attemptID)}/complete`, {
      method: 'POST', body: JSON.stringify(code === undefined ? {} : { code })
    })
  }

  async cancelOAuth(integrationId: string, attemptID: string): Promise<void> {
    await this.request(`/api/integration/${encodeURIComponent(integrationId)}/connect/oauth/${encodeURIComponent(attemptID)}`, { method: 'DELETE' })
  }

  async connectCommand(integrationId: string, methodID: string): Promise<{ attemptID: string }> {
    return this.request(`/api/integration/${encodeURIComponent(integrationId)}/connect/command`, {
      method: 'POST', body: JSON.stringify({ methodID })
    })
  }

  async commandStatus(integrationId: string, attemptID: string): Promise<NexAttemptState> {
    return this.request(`/api/integration/${encodeURIComponent(integrationId)}/connect/command/${encodeURIComponent(attemptID)}`)
  }

  async cancelCommand(integrationId: string, attemptID: string): Promise<void> {
    await this.request(`/api/integration/${encodeURIComponent(integrationId)}/connect/command/${encodeURIComponent(attemptID)}`, { method: 'DELETE' })
  }

  async connectExternal(integrationId: string, methodID: string): Promise<void> {
    await this.request(`/api/integration/${encodeURIComponent(integrationId)}/connect/external`, {
      method: 'POST', body: JSON.stringify({ methodID })
    })
  }

  /** Xoá một credential (đăng xuất). Không dùng `GET /api/provider` ở bất kỳ đâu (trả key nguyên văn). */
  async removeCredential(credentialID: string): Promise<void> {
    await this.request(`/api/credential/${encodeURIComponent(credentialID)}`, { method: 'DELETE' })
  }

  /**
   * Đọc SSE tới khi hàm huỷ được gọi. OpenCode phát frame `data: {...}` và `: heartbeat`
   * (không có dòng `event:`), nhưng vẫn chấp nhận dòng `event:` nếu có.
   * Khi mất kết nối SSE, chỉ nối lại luồng đọc `/api/event` — KHÔNG tự phát lại lệnh ghi hay tái dùng duyệt cũ.
   */
  subscribe(listener: (event: NexEvent) => void, options?: NexSubscribeOptions): () => void {
    const controller = new AbortController()
    void this.pump(listener, controller.signal, options)
    return () => controller.abort()
  }

  private async pump(listener: (event: NexEvent) => void, signal: AbortSignal, options?: NexSubscribeOptions): Promise<void> {
    let hadConnected = false
    let needsReconnectNotify = false
    while (!signal.aborted) {
      let disconnectReason = 'stream_closed'
      try {
        const response = await this.fetchImpl(`${this.baseUrl}/api/event`, {
          headers: { Authorization: basic(this.password), Accept: 'text/event-stream' }, signal
        })
        if (!response.ok || !response.body) throw new NexHttpError(response.status, 'Không mở được luồng sự kiện Nex')
        hadConnected = true
        if (needsReconnectNotify) {
          needsReconnectNotify = false
          try { options?.onReconnect?.() } catch { /* callback lỗi không làm rơi luồng */ }
        }
        const reader = response.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        let data: string[] = []
        while (!signal.aborted) {
          const chunk = await reader.read()
          if (chunk.done) break
          buffer += decoder.decode(chunk.value, { stream: true })
          const lines = buffer.split('\n')
          buffer = lines.pop() ?? ''
          for (const raw of lines) {
            const line = raw.replace(/\r$/, '')
            if (line.startsWith('data:')) {
              data.push(line.slice(5).trimStart())
              continue
            }
            if (line.trim() === '' && data.length > 0) {
              const frame = data.join('\n')
              data = []
              try {
                const value = JSON.parse(frame) as NexEvent
                if (value && typeof value.type === 'string') listener(value)
              } catch { /* frame hỏng: bỏ qua, không làm rơi luồng */ }
            }
          }
        }
        // Xoá sạch frame dở dang khi luồng đóng giữa chừng để không ghép lẫn sau reconnect.
        buffer = ''
        data = []
        reader.cancel().catch(() => {})
      } catch (err) {
        if (signal.aborted) return
        disconnectReason = err instanceof Error ? err.message : 'stream_error'
      }
      if (signal.aborted) return
      if (hadConnected) {
        needsReconnectNotify = true
        try {
          options?.onDisconnect?.({ reason: disconnectReason, replayWritesAllowed: false })
        } catch { /* callback lỗi không làm rơi luồng */ }
      }
      await new Promise((resolve) => setTimeout(resolve, this.reconnectDelayMs))
    }
  }
}
