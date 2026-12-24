export interface MermaidInitConfig {
  startOnLoad: boolean
  securityLevel: 'strict' | 'stricter'
  suppressErrorRendering: boolean
  theme: 'dark' | 'default'
  htmlLabels?: boolean
  flowchart?: { htmlLabels?: boolean }
  maxEdges?: number
  maxTextSize?: number
  deterministicIds?: boolean
  deterministic?: boolean
}

export interface MermaidApi {
  initialize: (config: MermaidInitConfig) => void
  render: (id: string, text: string, container?: Element) => Promise<{ svg: string }>
}

export const MERMAID_SECURITY_LEVEL = 'strict' as const

export const MERMAID_RENDER_LIMITS = Object.freeze({
  maxEdges: 500,
  maxSourceLength: 50_000
})

export function buildMermaidConfig(theme: 'dark' | 'light' | 'default'): MermaidInitConfig {
  return {
    startOnLoad: false,
    securityLevel: MERMAID_SECURITY_LEVEL,
    suppressErrorRendering: true,
    htmlLabels: false,
    flowchart: { htmlLabels: false },
    maxEdges: MERMAID_RENDER_LIMITS.maxEdges,
    maxTextSize: MERMAID_RENDER_LIMITS.maxSourceLength,
    deterministicIds: false,
    deterministic: false,
    theme: theme === 'dark' ? 'dark' : 'default'
  }
}

const MERMAID_FILE = 'mermaid-11.min.js'

export function isLocalMermaidScriptUrl(src: string): boolean {
  if (!src || /^(?:[a-z][a-z\d+.-]*:|\/\/)/i.test(src)) return false
  return src.endsWith(`/${MERMAID_FILE}`)
}

/** Đường dẫn tới bản mermaid-11.min.js duy nhất đóng gói trong resources/graph-pages (dev, build thường, app.asar). */
export function mermaidScriptUrls(loc: Pick<Location, 'protocol' | 'pathname'>): string[] {
  if (loc.protocol === 'http:' || loc.protocol === 'https:') {
    return [`/_graph-pages/${MERMAID_FILE}`]
  }
  const packaged = `../../../graph-pages/${MERMAID_FILE}`
  const unpacked = `../../resources/graph-pages/${MERMAID_FILE}`
  return loc.pathname.includes('/app.asar/') ? [packaged, unpacked] : [unpacked, packaged]
}

const readGlobalMermaid = (): MermaidApi | undefined =>
  (globalThis as unknown as { mermaid?: MermaidApi }).mermaid

function injectScript(src: string): Promise<MermaidApi> {
  return new Promise((resolve, reject) => {
    if (!isLocalMermaidScriptUrl(src)) {
      reject(new Error('Chỉ cho phép nạp thư viện Mermaid cục bộ, chặn tài nguyên ngoài'))
      return
    }
    const existing = readGlobalMermaid()
    if (existing) {
      resolve(existing)
      return
    }
    const script = document.createElement('script')
    script.src = src
    script.async = true
    script.onload = () => {
      const api = readGlobalMermaid()
      if (api) resolve(api)
      else {
        script.remove()
        reject(new Error(`Đã tải ${src} nhưng không thấy đối tượng mermaid`))
      }
    }
    script.onerror = () => {
      script.remove()
      reject(new Error(`Không tải được thư viện sơ đồ tại ${src}`))
    }
    document.head.appendChild(script)
  })
}

let pending: Promise<MermaidApi> | undefined

/** Nạp dùng chung đúng một bản `mermaid-11.min.js` với trang `nxpage://` (không lặp gói npm riêng). */
export function loadMermaid(): Promise<MermaidApi> {
  const existing = readGlobalMermaid()
  if (existing) return Promise.resolve(existing)
  if (!pending) {
    pending = (async () => {
      const urls = mermaidScriptUrls(window.location)
      let lastError: unknown = new Error('Không tìm thấy thư viện Mermaid cục bộ')
      for (const url of urls) {
        try {
          return await injectScript(url)
        } catch (err) {
          lastError = err
        }
      }
      throw lastError
    })().catch((err: unknown) => {
      pending = undefined
      throw err
    })
  }
  return pending
}

/** Chỉ dùng cho test: xoá cache nạp để kiểm thử lại đường dẫn script. */
export function resetMermaidLoaderForTest(): void {
  pending = undefined
}
