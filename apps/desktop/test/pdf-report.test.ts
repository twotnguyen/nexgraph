import type { BrowserWindowConstructorOptions, SaveDialogOptions } from 'electron'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const electronMocks = vi.hoisted(() => ({
  downloadsDir: '',
  showSaveDialog: vi.fn(),
  createdOptions: [] as BrowserWindowConstructorOptions[],
  nextWindow: null as unknown
}))

vi.mock('electron', () => {
  const BrowserWindowMock = vi.fn((options: BrowserWindowConstructorOptions) => {
    electronMocks.createdOptions.push(options)
    return electronMocks.nextWindow
  })
  return {
    app: { getPath: () => electronMocks.downloadsDir },
    dialog: { showSaveDialog: electronMocks.showSaveDialog },
    BrowserWindow: BrowserWindowMock
  }
})

import {
  PDF_REPORT_CSP,
  type PdfBrowserWindowLike,
  exportReportPdf,
  sanitizePdfFilename,
  sanitizeReportHtml
} from '../src/main/features/export/pdf-report'

const rm = (path: string) => rmSync(path, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })

interface MockWinHarness {
  win: PdfBrowserWindowLike
  destroy: ReturnType<typeof vi.fn>
  loadURL: ReturnType<typeof vi.fn>
  printToPDF: ReturnType<typeof vi.fn>
  setWindowOpenHandler: ReturnType<typeof vi.fn>
  listeners: Map<string, ((...args: unknown[]) => void)[]>
  beforeRequestHandler: ((details: { url: string }, cb: (res: { cancel?: boolean }) => void) => void) | null
  permissionRequestHandler: ((wc: unknown, perm: string, cb: (granted: boolean) => void) => void) | null
  permissionCheckHandler: ((wc: unknown, perm: string) => boolean) | null
  setDestroyed: (value: boolean) => void
}

function makeMockWindow(options?: { printError?: Error; pdfBytes?: Buffer }): MockWinHarness {
  let destroyed = false
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>()
  let beforeRequestHandler: MockWinHarness['beforeRequestHandler'] = null
  let permissionRequestHandler: MockWinHarness['permissionRequestHandler'] = null
  let permissionCheckHandler: MockWinHarness['permissionCheckHandler'] = null

  const destroy = vi.fn(() => {
    destroyed = true
  })
  const loadURL = vi.fn(async () => {})
  const printToPDF = vi.fn(async () => {
    if (options?.printError) throw options.printError
    return options?.pdfBytes ?? Buffer.from('%PDF-1.4\nmock-content\n%%EOF')
  })
  const setWindowOpenHandler = vi.fn(() => {})

  const win: PdfBrowserWindowLike = {
    loadURL,
    isDestroyed: () => destroyed,
    destroy,
    webContents: {
      printToPDF,
      setWindowOpenHandler,
      on: (event, listener) => {
        const list = listeners.get(event) ?? []
        list.push(listener as (...args: unknown[]) => void)
        listeners.set(event, list)
      },
      session: {
        webRequest: {
          onBeforeRequest: (handler) => {
            beforeRequestHandler = handler
          }
        },
        setPermissionRequestHandler: (handler) => {
          permissionRequestHandler = handler
        },
        setPermissionCheckHandler: (handler) => {
          permissionCheckHandler = handler
        }
      }
    }
  }

  return {
    win,
    destroy,
    loadURL,
    printToPDF,
    setWindowOpenHandler,
    listeners,
    get beforeRequestHandler() {
      return beforeRequestHandler
    },
    get permissionRequestHandler() {
      return permissionRequestHandler
    },
    get permissionCheckHandler() {
      return permissionCheckHandler
    },
    setDestroyed: (value: boolean) => {
      destroyed = value
    }
  }
}

describe('exportReportPdf & HTML/path security', () => {
  let base: string
  let exportDir: string
  let outsideDir: string

  beforeEach(() => {
    base = mkdtempSync(join(tmpdir(), 'ng-pdf-report-'))
    exportDir = join(base, 'exports')
    outsideDir = join(base, 'outside')
    electronMocks.downloadsDir = join(base, 'downloads')
    mkdirSync(exportDir, { recursive: true })
    mkdirSync(outsideDir, { recursive: true })
    mkdirSync(electronMocks.downloadsDir, { recursive: true })
    electronMocks.createdOptions.length = 0
    electronMocks.showSaveDialog.mockReset()
  })

  afterEach(() => rm(base))

  it('tạo BrowserWindow ẩn với sandbox chặt, tắt JS/navigation/popup/mạng ngoài và ghi PDF qua dialog.showSaveDialog', async () => {
    const pdfPayload = Buffer.from('%PDF-1.4\nreport\n%%EOF')
    const mock = makeMockWindow({ pdfBytes: pdfPayload })
    const outPath = join(exportDir, 'bao-cao.pdf')
    const createdWith: BrowserWindowConstructorOptions[] = []
    const createWindow = vi.fn((opts: BrowserWindowConstructorOptions) => {
      createdWith.push(opts)
      return mock.win
    })
    const showSaveDialog = vi.fn(async (_opts: SaveDialogOptions) => ({
      canceled: false,
      filePath: outPath
    }))

    const result = await exportReportPdf({
      html: '<html><head><title>Báo cáo</title></head><body><h1>Tổng hợp</h1></body></html>',
      defaultFilename: '../../bao cao.pdf',
      savedExportDir: exportDir,
      createWindow,
      showSaveDialog
    })

    expect(result).toEqual({ filePath: outPath, bytes: pdfPayload.length })
    expect(readFileSync(outPath, 'utf8')).toBe('%PDF-1.4\nreport\n%%EOF')

    // Kiểm tra tên tệp gợi ý trong showSaveDialog đã được lọc traversal.
    expect(showSaveDialog).toHaveBeenCalledWith(
      expect.objectContaining({
        defaultPath: join(exportDir, 'bao cao.pdf'),
        filters: [{ name: 'PDF', extensions: ['pdf'] }]
      })
    )

    // Kiểm tra BrowserWindow options sandbox chặt.
    expect(createdWith).toHaveLength(1)
    expect(createdWith[0]).toMatchObject({
      show: false,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
        webSecurity: true,
        javascript: false
      }
    })

    // Kiểm tra chặn popup (setWindowOpenHandler -> deny).
    expect(mock.setWindowOpenHandler).toHaveBeenCalledTimes(1)
    const openHandler = mock.setWindowOpenHandler.mock.calls[0][0] as (details: unknown) => { action: string }
    expect(openHandler({ url: 'https://evil.example' })).toEqual({ action: 'deny' })

    // Kiểm tra chặn will-navigate và will-redirect.
    const navListeners = mock.listeners.get('will-navigate') ?? []
    expect(navListeners.length).toBeGreaterThanOrEqual(1)
    const preventNav = vi.fn()
    navListeners[0]({ preventDefault: preventNav }, 'https://evil.example')
    expect(preventNav).toHaveBeenCalledTimes(1)

    const redirectListeners = mock.listeners.get('will-redirect') ?? []
    expect(redirectListeners.length).toBeGreaterThanOrEqual(1)
    const preventRedirect = vi.fn()
    redirectListeners[0]({ preventDefault: preventRedirect }, 'https://evil.example')
    expect(preventRedirect).toHaveBeenCalledTimes(1)

    // Kiểm tra webRequest chỉ cho data: và chặn mọi URL ngoài.
    expect(mock.beforeRequestHandler).not.toBeNull()
    const cbData = vi.fn()
    mock.beforeRequestHandler?.({ url: 'data:text/html;charset=utf-8,hello' }, cbData)
    expect(cbData).toHaveBeenCalledWith({ cancel: false })
    const cbHttp = vi.fn()
    mock.beforeRequestHandler?.({ url: 'https://cdn.example.com/app.js' }, cbHttp)
    expect(cbHttp).toHaveBeenCalledWith({ cancel: true })

    // Kiểm tra HTML tải qua data URL đã chứa CSP chặt.
    expect(mock.loadURL).toHaveBeenCalledTimes(1)
    const loadedUrl = mock.loadURL.mock.calls[0][0] as string
    expect(loadedUrl.startsWith('data:text/html;charset=utf-8,')).toBe(true)
    const decodedHtml = decodeURIComponent(loadedUrl.slice('data:text/html;charset=utf-8,'.length))
    expect(decodedHtml).toContain(PDF_REPORT_CSP)

    expect(mock.printToPDF).toHaveBeenCalledWith({ printBackground: true })
    expect(mock.destroy).toHaveBeenCalledTimes(1)
  })

  it('luôn gọi win.destroy() trong finally ngay cả khi printToPDF ném lỗi', async () => {
    const mock = makeMockWindow({ printError: new Error('Chromium print failed') })
    const outPath = join(exportDir, 'fail.pdf')

    await expect(
      exportReportPdf({
        html: '<p>Test</p>',
        savedExportDir: exportDir,
        createWindow: () => mock.win,
        showSaveDialog: async () => ({ canceled: false, filePath: outPath })
      })
    ).rejects.toThrow('Chromium print failed')

    expect(mock.destroy).toHaveBeenCalledTimes(1)
    expect(existsSync(outPath)).toBe(false)
  })

  it('trả về null khi người dùng huỷ dialog.showSaveDialog và không tạo BrowserWindow', async () => {
    const createWindow = vi.fn()
    electronMocks.showSaveDialog.mockResolvedValueOnce({ canceled: true, filePath: undefined })

    const result = await exportReportPdf({
      html: '<p>Report</p>',
      defaultFilename: 'report.pdf',
      savedExportDir: exportDir,
      createWindow
    })

    expect(result).toBeNull()
    expect(electronMocks.showSaveDialog).toHaveBeenCalledTimes(1)
    expect(createWindow).not.toHaveBeenCalled()
  })

  it('kiểm soát đường dẫn destinationPath bằng isWithin(savedExportDir) và chặn thoát thư mục', async () => {
    const mock = makeMockWindow()
    const validTarget = join(exportDir, 'nested', 'summary.pdf')
    const ok = await exportReportPdf({
      html: '<p>Inside</p>',
      savedExportDir: exportDir,
      destinationPath: validTarget,
      createWindow: () => mock.win
    })
    expect(ok?.filePath).toBe(validTarget)
    expect(existsSync(validTarget)).toBe(true)

    const createOnEscape = vi.fn()
    await expect(
      exportReportPdf({
        html: '<p>Escape</p>',
        savedExportDir: exportDir,
        destinationPath: join(exportDir, '..', 'outside', 'evil.pdf'),
        createWindow: createOnEscape
      })
    ).rejects.toMatchObject({ code: 'outside_project' })

    await expect(
      exportReportPdf({
        html: '<p>No base</p>',
        destinationPath: join(outsideDir, 'evil.pdf'),
        createWindow: createOnEscape
      })
    ).rejects.toMatchObject({ code: 'outside_project' })

    expect(createOnEscape).not.toHaveBeenCalled()
  })

  it('sanitizeReportHtml loại bỏ script, iframe, on*=, javascript:, http(s):// và ép CSP chặt', () => {
    const dirty = [
      '<html><head><meta http-equiv="Content-Security-Policy" content="default-src *"></head>',
      '<body onload="alert(1)">',
      '<script>evil()</script><scr<script>ipt>nested()</script>',
      '<iframe src="https://evil.com"></iframe>',
      '<a href="javascript:steal()">click</a>',
      '<img src="https://tracker.example/pixel.png">',
      '<img src="data:image/png;base64,AAAA">',
      '<h1>Báo cáo sạch</h1>',
      '</body></html>'
    ].join('')

    const clean = sanitizeReportHtml(dirty)
    expect(clean.toLowerCase()).not.toContain('<script')
    expect(clean.toLowerCase()).not.toContain('<iframe')
    expect(clean.toLowerCase()).not.toContain('onload=')
    expect(clean.toLowerCase()).not.toContain('javascript:')
    expect(clean.toLowerCase()).not.toContain('https://')
    expect(clean).not.toContain('default-src *')
    expect(clean).toContain(PDF_REPORT_CSP)
    expect(clean).toContain('data:image/png;base64,AAAA')
    expect(clean).toContain('<h1>Báo cáo sạch</h1>')

    expect(sanitizePdfFilename('..\\..\\my:report?.pdf')).toBe('my-report-.pdf')
    expect(sanitizePdfFilename('')).toBe('nexgraph-report.pdf')
  })

  it('[EXP-02] sanitizeReportHtml giữ nguyên chuẩn SVG/XHTML xmlns nhưng vẫn chặn mọi URL http(s) bên ngoài', () => {
    const svgHtml = [
      '<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" viewBox="0 0 100 100">',
      '<foreignObject><div xmlns="http://www.w3.org/1999/xhtml">OK</div></foreignObject>',
      '<a href="https://evil.example/leak">leak</a>',
      '</svg>'
    ].join('')
    const clean = sanitizeReportHtml(svgHtml)
    expect(clean).toContain('xmlns="http://www.w3.org/2000/svg"')
    expect(clean).toContain('xmlns:xlink="http://www.w3.org/1999/xlink"')
    expect(clean).toContain('xmlns="http://www.w3.org/1999/xhtml"')
    expect(clean).not.toContain('https://evil.example')
  })

  it('[EXP-03] HTML lớn hơn 512 KiB tải qua tệp tạm file:// riêng (chặn file:// khác) và xoá sạch sau khi in PDF', async () => {
    const mock = makeMockWindow()
    const outPath = join(exportDir, 'large-report.pdf')
    const largeHtml = `<html><body><p>${'A'.repeat(600 * 1024)}</p></body></html>`
    let observedTempUrl = ''
    mock.loadURL.mockImplementationOnce(async (url: string) => {
      observedTempUrl = url
      const cbAllowed = vi.fn()
      mock.beforeRequestHandler?.({ url }, cbAllowed)
      expect(cbAllowed).toHaveBeenCalledWith({ cancel: false })
      const cbOtherFile = vi.fn()
      mock.beforeRequestHandler?.({ url: 'file:///etc/passwd' }, cbOtherFile)
      expect(cbOtherFile).toHaveBeenCalledWith({ cancel: true })
    })

    const res = await exportReportPdf({
      html: largeHtml,
      savedExportDir: exportDir,
      destinationPath: outPath,
      createWindow: () => mock.win
    })
    expect(res?.filePath).toBe(outPath)
    expect(observedTempUrl.startsWith('file://')).toBe(true)
    const tmpFilePath = new URL(observedTempUrl)
    expect(existsSync(tmpFilePath)).toBe(false)
  })

  it('chặn ghi đè symlink đích khi xuất PDF', async () => {
    const secretFile = join(outsideDir, 'secret.txt')
    writeFileSync(secretFile, 'do not touch')
    const linkTarget = join(exportDir, 'linked.pdf')

    let createdSymlink = false
    try {
      symlinkSync(secretFile, linkTarget)
      createdSymlink = true
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EPERM') throw error
    }

    if (createdSymlink) {
      const createWindow = vi.fn()
      await expect(
        exportReportPdf({
          html: '<p>Test</p>',
          savedExportDir: exportDir,
          destinationPath: linkTarget,
          createWindow
        })
      ).rejects.toMatchObject({ code: 'outside_project' })
      expect(createWindow).not.toHaveBeenCalled()
    }
  })
})
