export interface MermaidApi {
  initialize: (config: {
    startOnLoad: boolean
    securityLevel: 'strict'
    suppressErrorRendering: boolean
    theme: 'dark' | 'default'
  }) => void
  render: (id: string, text: string, container?: Element) => Promise<{ svg: string }>
}

const MERMAID_FILE = 'mermaid-11.min.js'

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
