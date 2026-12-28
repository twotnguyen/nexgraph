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

import {
  buildAppMenu,
  nexKeyToElectronAccelerator,
  setAppMenuLocale,
  updateAppMenuAccelerators,
  type MenuBuildOptions
} from '../src/main/app/appMenu'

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
  beforeEach(() => {
    h.built.length = 0
    h.appMenu = null
    h.isPackaged = false
    updateAppMenuAccelerators({})
    h.built.length = 0
    h.appMenu = null
  })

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

  it('bản dev có Tải lại (phím riêng, không role reload)/DevTools, bản đóng gói thì không, và không dùng role zoom/togglefullscreen', () => {
    const devMacView = menu(build({ isPackaged: false, platform: 'darwin' }), 'Xem')
    const devMacRoles = roles(devMacView)
    expect(devMacRoles).toContain('toggleDevTools')
    expect(devMacRoles).not.toContain('reload')
    expect(devMacRoles).not.toContain('resetZoom')
    expect(devMacRoles).not.toContain('zoomIn')
    expect(devMacRoles).not.toContain('zoomOut')
    expect(devMacRoles).not.toContain('togglefullscreen')

    const macReload = (devMacView.submenu ?? []).find((item) => item.label === 'Tải lại')
    expect(macReload?.role).toBeUndefined()
    expect(macReload?.accelerator).toBe('Control+Option+Command+R')

    const reloadWindow = vi.fn()
    const devWinView = menu(build({ isPackaged: false, platform: 'win32', reloadWindow }), 'Xem')
    const winReload = (devWinView.submenu ?? []).find((item) => item.label === 'Tải lại')
    expect(winReload?.role).toBeUndefined()
    expect(winReload?.accelerator).toBe('Control+Alt+Shift+F5')
    winReload?.click?.({} as never, { id: 1 } as never, undefined as never)
    expect(reloadWindow).toHaveBeenCalledWith({ id: 1 })

    const packagedMacView = menu(build({ isPackaged: true, platform: 'darwin' }), 'Xem')
    expect(roles(packagedMacView)).not.toContain('toggleDevTools')
    expect((packagedMacView.submenu ?? []).some((item) => item.label === 'Tải lại')).toBe(false)

    // Windows/Linux KHÔNG dùng role `togglefullscreen` (tránh chiếm F11 trước `debug.step_into`).
    const packagedWinRoles = roles(menu(build({ platform: 'win32', isPackaged: true }), 'Xem'))
    expect(packagedWinRoles).not.toContain('togglefullscreen')
    expect(packagedWinRoles).not.toContain('resetZoom')
    expect(packagedWinRoles).not.toContain('zoomIn')
    expect(packagedWinRoles).not.toContain('zoomOut')
  })

  it('Contextual Zoom dùng lệnh app.zoom_reset / app.zoom_in / app.zoom_out thay cho role Electron', () => {
    const send = vi.fn()
    const viewItems = menu(build({ locale: 'vi', platform: 'win32', send }), 'Xem').submenu ?? []
    const actual = viewItems.find((item) => item.label === 'Kích thước thực')
    const zoomIn = viewItems.find((item) => item.label === 'Phóng to')
    const zoomOut = viewItems.find((item) => item.label === 'Thu nhỏ')
    expect(actual?.role).toBeUndefined()
    expect(zoomIn?.role).toBeUndefined()
    expect(zoomOut?.role).toBeUndefined()
    actual?.click?.({} as never, undefined as never, undefined as never)
    zoomIn?.click?.({} as never, undefined as never, undefined as never)
    zoomOut?.click?.({} as never, undefined as never, undefined as never)
    expect(send).toHaveBeenNthCalledWith(1, 'app.zoom_reset')
    expect(send).toHaveBeenNthCalledWith(2, 'app.zoom_in')
    expect(send).toHaveBeenNthCalledWith(3, 'app.zoom_out')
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
      'Tổng quan', 'Kiến trúc', 'Kiến trúc C4', 'API', 'Tech stack', 'Hạ tầng & Cấu hình', 'Màn hình', 'Bản đồ', 'Luồng', 'Cơ sở dữ liệu', 'Graph', 'Báo cáo', 'Lịch sử', 'Học dự án', 'Nâng cấp', 'Sơ đồ', 'Pull request',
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
    const pagesItem = viView.find((item) => item.label === 'Sơ đồ')
    const prsItem = viView.find((item) => item.label === 'Pull request')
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
    expect(pagesItem?.click).toBeTypeOf('function')
    expect(prsItem?.click).toBeTypeOf('function')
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
    pagesItem?.click?.({} as never, undefined as never, undefined as never)
    prsItem?.click?.({} as never, undefined as never, undefined as never)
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
    expect(send).toHaveBeenNthCalledWith(11, 'view.pages')
    expect(send).toHaveBeenNthCalledWith(12, 'view.prs')

    const enView = menu(build({ locale: 'en' }), 'View').submenu ?? []
    const enLabels = enView.map((item) => item.label).filter((label): label is string => Boolean(label))
    expect(enLabels).not.toContain('Tree')
    expect(enLabels).not.toContain('Zoom Pane')
    expect(enLabels).toEqual(expect.arrayContaining([
      'Overview', 'Architecture', 'C4 Architecture', 'API', 'Tech Stack', 'Infrastructure & Config', 'Screens', 'Map', 'Flows', 'Database', 'Graph', 'Report', 'History', 'Study', 'Upgrades', 'Diagrams', 'Pull Requests',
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

    const sendWin = vi.fn()
    const winView = menu(build({ platform: 'win32', locale: 'en', send: sendWin }), 'View').submenu ?? []
    const winFs = winView.filter((item) => item.label === 'Toggle Full Screen' || item.role === 'togglefullscreen')
    expect(winFs).toHaveLength(1)
    expect(winFs[0].role).toBeUndefined()
    winFs[0].click?.({} as never, undefined as never, undefined as never)
    expect(sendWin).toHaveBeenCalledWith('window.toggle_fullscreen')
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

    // Menu File mới: file.save, file.toggle_auto_save (thay app-menu:auto-save), tab.close (thay editor.close_f4).
    const saveItem = (file.submenu ?? []).find((item) => item.label === 'Lưu')!
    const autoSaveItem = (file.submenu ?? []).find((item) => item.label === 'Tự lưu')!
    const closeEditorItem = (file.submenu ?? []).find((item) => item.label === 'Đóng editor')!
    saveItem.click!({} as never, undefined as never, undefined as never)
    autoSaveItem.click!({} as never, undefined as never, undefined as never)
    closeEditorItem.click!({} as never, undefined as never, undefined as never)
    expect(send).toHaveBeenCalledWith('file.save')
    expect(send).toHaveBeenCalledWith('file.toggle_auto_save')
    expect(send).toHaveBeenCalledWith('tab.close')
    expect(send).not.toHaveBeenCalledWith('app-menu:auto-save')
    expect(send).not.toHaveBeenCalledWith('editor.close_f4')
  })

  it('Help có mục Phím tắt (help.shortcuts) và Giấy phép mã nguồn mở (licenses.open)', () => {
    const send = vi.fn()
    const help = menu(build({ send }), 'Trợ giúp')
    const shortcuts = (help.submenu ?? []).find((entry) => entry.label === 'Phím tắt')
    const item = (help.submenu ?? []).find((entry) => entry.label === 'Giấy phép mã nguồn mở')
    expect(shortcuts).toBeTruthy()
    expect(item).toBeTruthy()
    shortcuts!.click!({} as never, undefined as never, undefined as never)
    item!.click!({} as never, undefined as never, undefined as never)
    expect(send).toHaveBeenNthCalledWith(1, 'help.shortcuts')
    expect(send).toHaveBeenNthCalledWith(2, 'licenses.open')
    const english = menu(build({ locale: 'en' }), 'Help')
    expect((english.submenu ?? []).some((entry) => entry.label === 'Keyboard Shortcuts')).toBe(true)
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

  it('nexKeyToElectronAccelerator chuyển phím 1 bước chuẩn xác và bỏ qua hợp âm 2 bước', () => {
    expect(nexKeyToElectronAccelerator('mod+shift+p', 'win32')).toBe('CommandOrControl+Shift+P')
    expect(nexKeyToElectronAccelerator('mod+s', 'darwin')).toBe('CommandOrControl+S')
    expect(nexKeyToElectronAccelerator('ctrl+mod+f', 'darwin')).toBe('Control+Command+F')
    expect(nexKeyToElectronAccelerator('ctrl+mod+f', 'win32')).toBe('Control+F')
    expect(nexKeyToElectronAccelerator('ctrl+shift+g', 'darwin')).toBe('Control+Shift+G')
    expect(nexKeyToElectronAccelerator('alt+arrowleft', 'win32')).toBe('Alt+Left')
    expect(nexKeyToElectronAccelerator('alt+pagedown', 'win32')).toBe('Alt+PageDown')
    expect(nexKeyToElectronAccelerator('mod+=', 'win32')).toBe('CommandOrControl+=')
    expect(nexKeyToElectronAccelerator('mod+,', 'darwin')).toBe('CommandOrControl+,')
    expect(nexKeyToElectronAccelerator('f11', 'win32')).toBe('F11')
    expect(nexKeyToElectronAccelerator('shift+f12', 'win32')).toBe('Shift+F12')
    // Hợp âm 2 bước, chuỗi rỗng và phím đơn không phải F-key bị bỏ qua.
    expect(nexKeyToElectronAccelerator('mod+k 1', 'win32')).toBeUndefined()
    expect(nexKeyToElectronAccelerator('mod+k mod+s', 'darwin')).toBeUndefined()
    expect(nexKeyToElectronAccelerator('mod+k /', 'win32')).toBeUndefined()
    expect(nexKeyToElectronAccelerator('', 'win32')).toBeUndefined()
    expect(nexKeyToElectronAccelerator('f', 'win32')).toBeUndefined()
  })

  it('updateAppMenuAccelerators gắn accelerator kèm registerAccelerator: false và giữ nguyên qua đổi ngôn ngữ', () => {
    const getWindow = () => null
    const current = (): Item[] => (h.appMenu as { template: Item[] }).template

    withPlatform('win32', () => {
      updateAppMenuAccelerators({
        'file.save': 'mod+s',
        'tab.close': 'mod+w',
        'window.toggle_fullscreen': 'f11',
        'app.zoom_in': 'mod+=',
        'help.shortcuts': 'mod+k /',
        'view.pages': 'mod+k 0'
      }, getWindow)
      const fileItems = menu(current(), 'Tệp').submenu ?? []
      const saveItem = fileItems.find((item) => item.label === 'Lưu')
      const closeItem = fileItems.find((item) => item.label === 'Đóng editor')
      expect(saveItem?.accelerator).toBe('CommandOrControl+S')
      expect(saveItem?.registerAccelerator).toBe(false)
      expect(closeItem?.accelerator).toBe('CommandOrControl+W')
      expect(closeItem?.registerAccelerator).toBe(false)

      const viewItems = menu(current(), 'Xem').submenu ?? []
      const fsItem = viewItems.find((item) => item.label === 'Bật/tắt toàn màn hình')
      const zoomInItem = viewItems.find((item) => item.label === 'Phóng to')
      const pagesItem = viewItems.find((item) => item.label === 'Sơ đồ')
      expect(fsItem?.accelerator).toBe('F11')
      expect(fsItem?.registerAccelerator).toBe(false)
      expect(zoomInItem?.accelerator).toBe('CommandOrControl+=')
      expect(zoomInItem?.registerAccelerator).toBe(false)
      // Chord 2 bước không gắn accelerator vào menu native.
      expect(pagesItem?.accelerator).toBeUndefined()

      const helpItems = menu(current(), 'Trợ giúp').submenu ?? []
      expect(helpItems.find((item) => item.label === 'Phím tắt')?.accelerator).toBeUndefined()

      // Đổi ngôn ngữ vẫn giữ nguyên accelerators đã đồng bộ.
      expect(setAppMenuLocale('en', getWindow)).toBe(true)
      const enSave = (menu(current(), 'File').submenu ?? []).find((item) => item.label === 'Save')
      expect(enSave?.accelerator).toBe('CommandOrControl+S')
      expect(enSave?.registerAccelerator).toBe(false)
    })
  })
})
