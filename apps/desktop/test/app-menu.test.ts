// Menu native (PR #49): cấu trúc template do main dựng — kiểm menu ứng dụng macOS, role soạn
// thảo cho ⌘C/⌘V/⌘Z, Tải lại/DevTools chỉ ở bản chưa đóng gói, zoom, và nhãn theo ngôn ngữ UI.
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { MenuItemConstructorOptions } from 'electron'

const h = vi.hoisted(() => ({
  isPackaged: false,
  built: [] as unknown[],
  appMenu: null as unknown
}))

vi.mock('electron', () => ({
  app: {
    get isPackaged() { return h.isPackaged },
    getName: () => 'NexGraph'
  },
  BrowserWindow: { getFocusedWindow: () => null },
  Menu: {
    buildFromTemplate: (template: unknown) => { h.built.push(template); return { template } },
    setApplicationMenu: (menu: unknown) => { h.appMenu = menu }
  }
}))

import { buildAppMenu, setAppMenuLocale, type MenuBuildOptions } from '../src/main/app/appMenu'

type Item = MenuItemConstructorOptions & { submenu?: Item[] }
const build = (patch: Partial<MenuBuildOptions> = {}): Item[] => buildAppMenu({
  locale: 'vi', isPackaged: false, platform: 'darwin', send: vi.fn(), appName: 'NexGraph', ...patch
}) as Item[]
const menu = (template: Item[], label: string): Item => {
  const found = template.find((item) => item.label === label)
  if (!found) throw new Error(`thiếu menu ${label}: ${template.map((i) => i.label).join(', ')}`)
  return found
}
const roles = (item: Item): string[] => (item.submenu ?? []).flatMap((sub) => sub.role ? [sub.role] : [])

/** `installAppMenu` đọc `process.platform` của máy chạy test — ghim platform để kiểm cả hai nhánh. */
const withPlatform = (platform: NodeJS.Platform, run: () => void): void => {
  const previous = Object.getOwnPropertyDescriptor(process, 'platform')!
  Object.defineProperty(process, 'platform', { value: platform, configurable: true })
  try { run() } finally { Object.defineProperty(process, 'platform', previous) }
}

describe('template menu hệ thống', () => {
  beforeEach(() => { h.built.length = 0; h.appMenu = null; h.isPackaged = false })

  it('macOS: menu đầu tiên là menu ứng dụng có About/Hide/Quit', () => {
    const template = build()
    expect(template[0].label).toBe('NexGraph')
    expect(roles(template[0])).toEqual(expect.arrayContaining(['about', 'hide', 'hideOthers', 'unhide', 'quit']))
  })

  it('macOS: Edit có đủ role soạn thảo để ⌘Z/⌘C/⌘V/⌘X/⌘A chạy trong Monaco và ô nhập', () => {
    const editRoles = roles(menu(build(), 'Sửa'))
    for (const role of ['undo', 'redo', 'cut', 'copy', 'paste', 'delete', 'selectAll']) expect(editRoles).toContain(role)
    // Vẫn giữ lệnh NexGraph phía dưới nhóm role.
    expect((menu(build(), 'Sửa').submenu ?? []).some((item) => item.label === 'Tìm và mở tệp…')).toBe(true)
  })

  it('bản dev có Tải lại/DevTools, bản đóng gói thì không', () => {
    const dev = roles(menu(build({ isPackaged: false }), 'Xem'))
    expect(dev).toEqual(expect.arrayContaining(['reload', 'toggleDevTools', 'resetZoom', 'zoomIn', 'zoomOut']))
    // macOS không dùng role `togglefullscreen` (tránh bug Electron #52821 nhân đôi mục 🌐F + ⌃⌘F).
    expect(dev).not.toContain('togglefullscreen')
    const packaged = roles(menu(build({ isPackaged: true }), 'Xem'))
    expect(packaged).not.toContain('reload')
    expect(packaged).not.toContain('toggleDevTools')
    expect(packaged).toEqual(expect.arrayContaining(['resetZoom', 'zoomIn', 'zoomOut']))
    // Windows/Linux vẫn dùng role chuẩn `togglefullscreen` (F11).
    expect(roles(menu(build({ platform: 'win32', isPackaged: true }), 'Xem'))).toContain('togglefullscreen')
  })

  it('P2-02: menu Xem gỡ view.tree, thêm Cơ sở dữ liệu & Nâng cấp, đồng bộ nhãn với Command Palette', () => {
    const send = vi.fn()
    const viView = menu(build({ locale: 'vi', send }), 'Xem').submenu ?? []
    const viLabels = viView.map((item) => item.label).filter((label): label is string => Boolean(label))
    expect(viLabels).not.toContain('Cây')
    expect(viLabels).not.toContain('Đồ thị')
    expect(viLabels).not.toContain('Phóng to khung')
    expect(viLabels).not.toContain('Bố cục căn giữa')
    expect(viLabels).toEqual(expect.arrayContaining([
      'Tổng quan', 'Kiến trúc', 'Kiến trúc C4', 'API', 'Tech stack', 'Hạ tầng & Cấu hình', 'Màn hình', 'Bản đồ', 'Luồng', 'Cơ sở dữ liệu', 'Graph', 'Báo cáo', 'Lịch sử', 'Học dự án', 'Nâng cấp',
      'Phóng to cửa sổ đang chọn', 'Bố cục giữa'
    ]))

    const overviewItem = viView.find((item) => item.label === 'Tổng quan')
    const c4Item = viView.find((item) => item.label === 'Kiến trúc C4')
    const apiItem = viView.find((item) => item.label === 'API')
    const stackItem = viView.find((item) => item.label === 'Tech stack')
    const infraItem = viView.find((item) => item.label === 'Hạ tầng & Cấu hình')
    const screensItem = viView.find((item) => item.label === 'Màn hình')
    const databaseItem = viView.find((item) => item.label === 'Cơ sở dữ liệu')
    const historyItem = viView.find((item) => item.label === 'Lịch sử')
    const studyItem = viView.find((item) => item.label === 'Học dự án')
    const upgradesItem = viView.find((item) => item.label === 'Nâng cấp')
    expect(overviewItem?.click).toBeTypeOf('function')
    expect(c4Item?.click).toBeTypeOf('function')
    expect(apiItem?.click).toBeTypeOf('function')
    expect(stackItem?.click).toBeTypeOf('function')
    expect(infraItem?.click).toBeTypeOf('function')
    expect(screensItem?.click).toBeTypeOf('function')
    expect(databaseItem?.click).toBeTypeOf('function')
    expect(historyItem?.click).toBeTypeOf('function')
    expect(studyItem?.click).toBeTypeOf('function')
    expect(upgradesItem?.click).toBeTypeOf('function')
    overviewItem?.click?.({} as never, undefined as never, undefined as never)
    c4Item?.click?.({} as never, undefined as never, undefined as never)
    apiItem?.click?.({} as never, undefined as never, undefined as never)
    stackItem?.click?.({} as never, undefined as never, undefined as never)
    infraItem?.click?.({} as never, undefined as never, undefined as never)
    screensItem?.click?.({} as never, undefined as never, undefined as never)
    databaseItem?.click?.({} as never, undefined as never, undefined as never)
    historyItem?.click?.({} as never, undefined as never, undefined as never)
    studyItem?.click?.({} as never, undefined as never, undefined as never)
    upgradesItem?.click?.({} as never, undefined as never, undefined as never)
    expect(send).toHaveBeenNthCalledWith(1, 'view.overview')
    expect(send).toHaveBeenNthCalledWith(2, 'view.c4')
    expect(send).toHaveBeenNthCalledWith(3, 'view.api')
    expect(send).toHaveBeenNthCalledWith(4, 'view.stack')
    expect(send).toHaveBeenNthCalledWith(5, 'view.infra')
    expect(send).toHaveBeenNthCalledWith(6, 'view.screens')
    expect(send).toHaveBeenNthCalledWith(7, 'view.database')
    expect(send).toHaveBeenNthCalledWith(8, 'view.history')
    expect(send).toHaveBeenNthCalledWith(9, 'view.study')
    expect(send).toHaveBeenNthCalledWith(10, 'view.upgrades')

    const enView = menu(build({ locale: 'en' }), 'View').submenu ?? []
    const enLabels = enView.map((item) => item.label).filter((label): label is string => Boolean(label))
    expect(enLabels).not.toContain('Tree')
    expect(enLabels).not.toContain('Zoom Pane')
    expect(enLabels).toEqual(expect.arrayContaining([
      'Overview', 'Architecture', 'C4 Architecture', 'API', 'Tech Stack', 'Infrastructure & Config', 'Screens', 'Map', 'Flows', 'Database', 'Graph', 'Report', 'History', 'Study', 'Upgrades',
      'Zoom Selected Pane', 'Centered Layout'
    ]))
  })

  it('P2-02: menu Xem chỉ có đúng 1 mục Bật/tắt toàn màn hình trên cả macOS và Windows', () => {
    const macView = menu(build({ platform: 'darwin', locale: 'vi' }), 'Xem').submenu ?? []
    const macFs = macView.filter((item) => item.label === 'Bật/tắt toàn màn hình' || item.role === 'togglefullscreen')
    expect(macFs).toHaveLength(1)
    expect(macFs[0].role).toBeUndefined()
    expect(macFs[0].accelerator).toBe('Control+Command+F')

    let full = false
    const fakeWin = {
      isDestroyed: () => false,
      isFullScreen: () => full,
      setFullScreen: vi.fn((next: boolean) => { full = next })
    }
    macFs[0].click?.({} as never, fakeWin as never, undefined as never)
    expect(fakeWin.setFullScreen).toHaveBeenCalledWith(true)
    macFs[0].click?.({} as never, fakeWin as never, undefined as never)
    expect(fakeWin.setFullScreen).toHaveBeenLastCalledWith(false)

    const winView = menu(build({ platform: 'win32', locale: 'en' }), 'View').submenu ?? []
    const winFs = winView.filter((item) => item.label === 'Toggle Full Screen' || item.role === 'togglefullscreen')
    expect(winFs).toHaveLength(1)
    expect(winFs[0].role).toBe('togglefullscreen')
  })

  it('Windows/Linux: không có menu ứng dụng, vẫn có menu cửa sổ và Help', () => {
    const template = build({ platform: 'win32' })
    expect(template[0].label).toBe('Tệp')
    expect(menu(template, 'Cửa sổ').submenu?.some((item) => item.label === 'Đóng cửa sổ')).toBe(true)
    expect(menu(template, 'Trợ giúp')).toBeTruthy()
  })

  it('nhãn đổi theo ngôn ngữ UI (vi ↔ en)', () => {
    expect(build({ locale: 'en' }).map((item) => item.label)).toEqual(['NexGraph', 'File', 'Edit', 'View', 'Window', 'Help'])
    expect(build({ locale: 'vi' }).map((item) => item.label)).toEqual(['NexGraph', 'Tệp', 'Sửa', 'Xem', 'Cửa sổ', 'Trợ giúp'])
    const open = menu(build({ locale: 'en' }), 'File').submenu?.find((item) => item.label === 'Open File…')
    expect(open).toBeTruthy()
  })

  it('mục lệnh gửi đúng id sang renderer, không có mục giả "workspace" không backend', () => {
    const send = vi.fn()
    const file = menu(build({ send }), 'Tệp')
    const labels = (file.submenu ?? []).map((item) => item.label ?? '')
    expect(labels.some((label) => /workspace/i.test(label))).toBe(false)
    const newWindow = (file.submenu ?? []).find((item) => item.label === 'Cửa sổ mới')!
    newWindow.click!({} as never, undefined as never, undefined as never)
    expect(send).toHaveBeenCalledWith('window.new')
  })

  it('Help có mục Giấy phép mã nguồn mở gửi licenses.open (LIC-2)', () => {
    const send = vi.fn()
    const help = menu(build({ send }), 'Trợ giúp')
    const item = (help.submenu ?? []).find((entry) => entry.label === 'Giấy phép mã nguồn mở')
    expect(item).toBeTruthy()
    item!.click!({} as never, undefined as never, undefined as never)
    expect(send).toHaveBeenCalledWith('licenses.open')
    const english = menu(build({ locale: 'en' }), 'Help')
    expect((english.submenu ?? []).some((entry) => entry.label === 'Open Source Licenses')).toBe(true)
  })

  it('Kiểm tra cập nhật: macOS ở menu ứng dụng, Windows ở Trợ giúp, chạy thẳng trong main', () => {
    const checkUpdates = vi.fn()
    const send = vi.fn()
    const find = (item: Item, label: string) => (item.submenu ?? []).find((entry) => entry.label === label)

    const mac = build({ platform: 'darwin', checkUpdates, send })
    const macItem = find(menu(mac, 'NexGraph'), 'Kiểm tra cập nhật…')
    expect(macItem).toBeTruthy()
    expect(find(menu(mac, 'Trợ giúp'), 'Kiểm tra cập nhật…')).toBeUndefined()
    macItem!.click!({} as never, undefined as never, undefined as never)
    expect(checkUpdates).toHaveBeenCalledTimes(1)
    expect(send).not.toHaveBeenCalled()

    const win = build({ platform: 'win32', locale: 'en', checkUpdates })
    find(menu(win, 'Help'), 'Check for Updates…')!.click!({} as never, undefined as never, undefined as never)
    expect(checkUpdates).toHaveBeenCalledTimes(2)

    // Không đăng ký trình kiểm (test, labs) thì không có mục chết.
    expect(find(menu(build({ platform: 'win32' }), 'Trợ giúp'), 'Kiểm tra cập nhật…')).toBeUndefined()
  })

  it('setAppMenuLocale chỉ nhận vi/en và dựng lại menu, đúng cả macOS và Windows', () => {
    const getWindow = () => null
    const current = (): Item[] => (h.appMenu as { template: Item[] }).template
    const labels = (): string[] => current().map((item) => item.label ?? '')

    expect(setAppMenuLocale('fr', getWindow)).toBe(false)
    expect(h.built).toHaveLength(0)

    // macOS: menu ứng dụng đứng đầu nên File/Tệp là mục thứ hai — tìm theo nhãn, không theo chỉ số.
    withPlatform('darwin', () => {
      expect(setAppMenuLocale('en', getWindow)).toBe(true)
      expect(h.built).toHaveLength(1)
      expect(labels()[0]).toBe('NexGraph')
      expect(menu(current(), 'File').submenu?.length).toBeGreaterThan(0)
      expect(setAppMenuLocale('vi', getWindow)).toBe(true)
      expect(h.built).toHaveLength(2)
      expect(labels()[0]).toBe('NexGraph')
      expect(menu(current(), 'Tệp').submenu?.length).toBeGreaterThan(0)
    })

    // Windows/Linux: không có menu ứng dụng — File/Tệp đứng đầu (đây là ca CI Windows bắt được).
    withPlatform('win32', () => {
      expect(setAppMenuLocale('en', getWindow)).toBe(true)
      expect(h.built).toHaveLength(3)
      expect(labels()[0]).toBe('File')
      expect(menu(current(), 'File').submenu?.length).toBeGreaterThan(0)
      expect(setAppMenuLocale('vi', getWindow)).toBe(true)
      expect(h.built).toHaveLength(4)
      expect(labels()[0]).toBe('Tệp')
      expect(menu(current(), 'Tệp').submenu?.length).toBeGreaterThan(0)
    })
  })
})
