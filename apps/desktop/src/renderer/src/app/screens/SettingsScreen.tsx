import type { AuthEventView, AuthPromptView, ModelInfo, ProviderInfo, RuntimeCapabilitiesReport } from '@nexgraph/contracts/agent-types'
import type { AiSettings, ProjectSummary } from '@nexgraph/contracts/graph-types'
import { type UIEvent, useCallback, useEffect, useRef, useState } from 'react'
import { AuthLinks } from '../../features/agent/AuthLinks'
import { setNotifyPrefs, useNotifyPrefs } from '../../features/agent/agentNotify'
import { ConnectionDialog } from '../../features/agent/ConnectionDialog'
import {
  type QueryStudioTemplateView,
  type ToolCatalogPopoverEntry,
  ToolCatalogPopover
} from '../../features/agent/ToolCatalogPopover'
import { EvalMetricsSection } from '../../features/report/EvalMetricsSection'
import { ExtensionList } from '../../features/settings/ExtensionList'
import { KeymapEditor } from '../../features/settings/KeymapEditor'
import { ProfileEditor } from '../../features/settings/ProfileEditor'
import { RuntimeDiagnosticsPanel } from '../../features/settings/RuntimeDiagnosticsPanel'
import { tr, vi } from '../../i18n/strings'
import { eventToStroke, shortcutHint, useKeybindings } from '../../shared/lib/commands'
import { ESCAPE_PRIORITY, useEscapeLayer } from '../../shared/lib/escapeStack'
import { registerActiveLocalShortcuts } from '../../shared/lib/viewShortcuts'
import { setBlame, setEditorPrefs, setVimMode, useBlame, useEditorPrefs, useVimMode } from '../../shared/lib/editorPrefs'
import { errorMsg } from '../../shared/lib/errorText'
import { CHAT_WIDTH, setChatDock, setChatWidth, setExplorerOpen, setStatusBar, setStatusItemHidden, setTerminalHeight, TERMINAL_HEIGHT, useChatDock, useChatWidth, useExplorerOpen, useHiddenStatusItems, useStatusBar, useTerminalHeight } from '../../shared/lib/layoutPrefs'
import { formatNumber, setLocale, useLocale } from '../../shared/lib/locale'
import { type Message, msg, msgText } from '../../shared/lib/messages'
import { STATUS_BAR_ITEMS } from '../../shared/lib/statusBarRegistry'
import { setTheme, THEMES, useThemeId, useThemesVersion } from '../../shared/lib/useTheme'
import { formatUpdateBytes, formatUpdateSpeed, useAppUpdate } from '../../shared/lib/useAppUpdate'
import { Icon, type IconName } from '../../shared/ui/icons'
import { Toast, type ToastTone } from '../../shared/ui/Toast'
import './settings.css'

type TestResult = { message: Message; detail?: string; contextWarning?: number }
const errCode = (e: unknown): string | undefined => (e && typeof e === 'object' && 'code' in e ? String((e as { code: unknown }).code) : undefined)

const EMPTY_CUSTOM = { id: '', label: '', baseUrl: '', model: '', apiKey: '', contextWindow: '' }
/** Cùng giới hạn với `saveCustomProvider` ở main: số nguyên dương ≤ 10 triệu; để trống = tự nhận/mặc định. */
const parseContextWindow = (raw: string): { value?: number; invalid: boolean } => {
  const text = raw.trim()
  if (text === '') return { invalid: false }
  const value = Number(text)
  return Number.isInteger(value) && value > 0 && value <= 10_000_000 ? { value, invalid: false } : { invalid: true }
}
const STATUS_ITEMS = STATUS_BAR_ITEMS.filter(({ id }) => id !== 'engine').map(({ id, labelKey }) => ({ id, label: labelKey }))

// Từ khoá cho ô tìm: tiêu đề và vài chữ người dùng hay gõ của mỗi mục.
const SECTION_WORDS = {
  theme: () => tr('Giao diện theme màu sáng tối dark light bộ icon tệp file icons'),
  chat: () => tr('Khung chat AI trợ lý vị trí trái phải dock độ rộng panels bảng'),
  editor: () => tr('Trình soạn thảo editor vim chế độ phím cỡ chữ font size tab ngắt dòng wrap định dạng lưu format auto save tự lưu terminal'),
  keymap: () => tr('Phím tắt keymap keybinding shortcut lệnh bàn phím base keymap vs code vscode jetbrains sublime nguồn'),
  blame: () => tr('Version Control Git blame inline từng dòng tác giả commit tóm tắt độ trễ'),
  layout: () => tr('Panels bảng bố cục terminal chiều cao cây tệp explorer mở sẵn thanh trạng thái status bar'),
  profiles: () => tr('Hồ sơ trợ lý profile tool công cụ chạy lệnh agent'),
  tools: () => tr('Công cụ danh mục @tools.catalog batch_query Query Studio subagent P0-16 hoãn có điều kiện'),
  notify: () => tr('Thông báo hệ thống âm thanh chuông trợ lý xong lỗi chờ duyệt cửa sổ nền notification sound'),
  extensions: () => tr('Extension tiện ích mở rộng plugin theme lệnh cài'),
  quick: () => tr('Kết nối nhanh ollama local tài khoản AI'),
  apikey: () => tr('API key nhà cung cấp OpenAI Anthropic Claude khoá'),
  custom: () => tr('Nhà cung cấp tuỳ chỉnh custom base URL OpenRouter'),
  oauth: () => tr('Đăng nhập gói đăng ký ChatGPT OAuth'),
  model: () => tr('Mô hình model runtime Nex kiểm tra kết nối chẩn đoán năng lực OpenCode'),
  eval: () => tr('Phòng đo Eval hồi quy benchmark recall ndcg mrr chất lượng truy hồi'),
  privacy: () => tr('Quyền riêng tư dữ liệu bảo mật'),
  about: () => tr('Giới thiệu về phiên bản cập nhật update mới tự động giấy phép mã nguồn mở open source license'),
  language: () => tr('Ngôn ngữ giao diện language locale Tiếng Việt English')
}
const PAGES = (): { id: string; label: string; icon: IconName; sections: (keyof typeof SECTION_WORDS)[] }[] => [
  { id: 'appearance', label: tr('Giao diện'), icon: 'palette', sections: ['theme', 'language', 'editor'] },
  { id: 'keymap', label: tr('Phím tắt'), icon: 'keyboard', sections: ['keymap'] },
  { id: 'panels', label: tr('Bảng'), icon: 'panelLeft', sections: ['chat', 'layout'] },
  { id: 'vcs', label: tr('Quản lý phiên bản'), icon: 'branch', sections: ['blame'] },
  { id: 'agent', label: tr('Trợ lý AI'), icon: 'spark', sections: ['profiles', 'notify'] },
  { id: 'tools', label: tr('Công cụ'), icon: 'shield', sections: ['tools'] },
  { id: 'extensions', label: tr('Extension'), icon: 'plug', sections: ['extensions'] },
  { id: 'ai', label: tr('Tài khoản AI'), icon: 'plug', sections: ['quick', 'apikey', 'custom', 'oauth'] },
  { id: 'model', label: tr('Mô hình'), icon: 'spark', sections: ['model'] },
  { id: 'eval', label: tr('Phòng đo (Eval)'), icon: 'report', sections: ['eval'] },
  { id: 'privacy', label: tr('Quyền riêng tư'), icon: 'shield', sections: ['privacy'] },
  { id: 'about', label: tr('Giới thiệu'), icon: 'info', sections: ['about'] }
]

function NumberSetting({ id, value, min, max, onChange }: { id: string; value: number; min: number; max: number; onChange: (value: number) => void }) {
  const [draft, setDraft] = useState(String(value))
  useEffect(() => setDraft(String(value)), [value])
  return <input id={id} type="number" min={min} max={max} step={1} value={draft}
    onChange={(event) => {
      const next = event.currentTarget.value
      setDraft(next)
      const n = event.currentTarget.valueAsNumber
      if (Number.isInteger(n) && n >= min && n <= max) onChange(n)
    }}
    onBlur={() => {
      const n = Number(draft)
      if (draft.trim() && Number.isFinite(n)) {
        const clamped = Math.min(max, Math.max(min, Math.round(n)))
        onChange(clamped)
        setDraft(String(clamped))
      } else setDraft(String(value))
    }} />
}

/** Màn Tài khoản AI: key theo nhà cung cấp → nhà cung cấp tuỳ chỉnh → OAuth gói đăng ký → chọn model → kiểm tra kết nối. */
export function SettingsScreen({ onBack, initialPage, initialKeymapQuery, onOpenLicenses, backLabel = vi.settings.back }: { onBack: () => void; initialPage?: string; initialKeymapQuery?: string; onOpenLicenses?: () => void; backLabel?: string }) {
  const [providers, setProviders] = useState<ProviderInfo[]>([])
  const [providersLoaded, setProvidersLoaded] = useState(false)
  const [models, setModels] = useState<ModelInfo[]>([])
  const [settings, setSettings] = useState<AiSettings | null>(null)
  const [keyProvider, setKeyProvider] = useState('')
  const [keyInput, setKeyInput] = useState('')
  const [custom, setCustom] = useState(EMPTY_CUSTOM)
  const contextInvalid = parseContextWindow(custom.contextWindow).invalid
  const [loginEvent, setLoginEvent] = useState<AuthEventView | null>(null)
  const [loginPrompt, setLoginPrompt] = useState<AuthPromptView | null>(null)
  const [promptInput, setPromptInput] = useState('')
  const [loginProvider, setLoginProvider] = useState<string | null>(null)
  const [testResult, setTestResult] = useState<TestResult | null>(null)
  // Hàng đợi toast: nhiều auth:notice cùng lúc phải hiện đủ, không ghi đè nhau.
  const [toasts, setToasts] = useState<{ id: number; message: string; tone: ToastTone }[]>([])
  const toastSeq = useRef(0)
  const dismissToast = useCallback((id: number) => setToasts((list) => list.filter((t) => t.id !== id)), [])
  const pushToast = useCallback(
    (message: string, tone: ToastTone = 'success') =>
      setToasts((list) => [...list, { id: ++toastSeq.current, message, tone }]),
    []
  )
  const [error, setError] = useState<Message | null>(null)
  const [working, setWorking] = useState(false)
  const [testing, setTesting] = useState(false)
  const [connecting, setConnecting] = useState<'oauth' | 'api_key' | 'local' | null>(null)
  const loginPending = useRef(false)
  const operation = useRef(false)
  const themeId = useThemeId()
  useThemesVersion()
  const vimMode = useVimMode()
  const editorPrefs = useEditorPrefs()
  const notifyPrefs = useNotifyPrefs()
  const [query, setQuery] = useState('')
  const [activePage, setActivePage] = useState('appearance')
  const [isRecordingKeymap, setIsRecordingKeymap] = useState(false)
  const searchInputRef = useRef<HTMLInputElement>(null)
  useKeybindings()
  useEscapeLayer(ESCAPE_PRIORITY.DIALOG, !isRecordingKeymap && !connecting, onBack)
  useEffect(() => registerActiveLocalShortcuts([
    { key: 'escape', title: 'Đóng cài đặt', scope: 'Settings' },
    { key: 'mod+f', title: 'Tìm cài đặt', scope: 'Settings' }
  ]), [])
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || connecting) return
      const target = event.target instanceof Element ? event.target : null
      if (target?.closest('[data-keymap-recorder]')) return
      if (eventToStroke(event) === 'mod+f') {
        event.preventDefault()
        event.stopPropagation()
        searchInputRef.current?.focus()
        searchInputRef.current?.select()
      }
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [connecting])
  const blameOn = useBlame()
  const chatDock = useChatDock()
  const chatWidth = useChatWidth()
  const terminalHeight = useTerminalHeight()
  const explorerOpen = useExplorerOpen()
  const statusBar = useStatusBar()
  const hiddenStatusItems = useHiddenStatusItems()
  const locale = useLocale()
  const [appVersion, setAppVersion] = useState('')
  const updateState = useAppUpdate()
  const [runtimeOpen, setRuntimeOpen] = useState(false)
  const [runtimeReport, setRuntimeReport] = useState<RuntimeCapabilitiesReport | null>(null)
  const [runtimeLoading, setRuntimeLoading] = useState(false)
  const [runtimeError, setRuntimeError] = useState<Message | null>(null)
  const [evalProjects, setEvalProjects] = useState<ProjectSummary[]>([])
  const [evalProjectId, setEvalProjectId] = useState('')
  const [evalProjectsError, setEvalProjectsError] = useState<Message | null>(null)
  const [toolsProjectId, setToolsProjectId] = useState('')
  const [toolsAllowCommands, setToolsAllowCommands] = useState(false)
  const [toolsCatalogEntries, setToolsCatalogEntries] = useState<ToolCatalogPopoverEntry[] | undefined>(undefined)
  const [toolsStudioTemplates, setToolsStudioTemplates] = useState<QueryStudioTemplateView[] | undefined>(undefined)
  const [toolsCatalogMode, setToolsCatalogMode] = useState<'ask' | 'plan' | 'edit'>('ask')
  const [toolsCatalogError, setToolsCatalogError] = useState<Message | null>(null)
  const loadEvalProjects = useCallback(async () => {
    setEvalProjectsError(null)
    try {
      const list = await window.nexgraph.project.list()
      setEvalProjects(list)
      setEvalProjectId((cur) => (cur && list.some((p) => p.project_id === cur) ? cur : (list[0]?.project_id ?? '')))
      setToolsProjectId((cur) => (cur && list.some((p) => p.project_id === cur) ? cur : (list[0]?.project_id ?? '')))
    } catch (e) {
      setEvalProjectsError(errorMsg(e))
    }
  }, [])
  useEffect(() => {
    void loadEvalProjects()
  }, [loadEvalProjects])
  useEffect(() => {
    if (!toolsProjectId) {
      setToolsCatalogEntries(undefined)
      setToolsStudioTemplates(undefined)
      setToolsAllowCommands(false)
      return
    }
    let alive = true
    setToolsCatalogError(null)
    const getExecFn = window.nexgraph.agent?.getExecution
    if (typeof getExecFn === 'function') {
      void getExecFn(toolsProjectId)
        .then((ex) => { if (alive) setToolsAllowCommands(Boolean(ex?.allowCommands)) })
        .catch(() => { if (alive) setToolsAllowCommands(false) })
    } else {
      setToolsAllowCommands(false)
    }
    const catalogFn = window.nexgraph.agent?.toolCatalog
    if (typeof catalogFn === 'function') {
      void catalogFn(toolsProjectId, { mode: toolsCatalogMode })
        .then((res) => { if (alive) setToolsCatalogEntries(res.tools) })
        .catch((err) => { if (alive) setToolsCatalogError(errorMsg(err)) })
    }
    const listFn = window.nexgraph.agent?.queryStudioList
    if (typeof listFn === 'function') {
      void listFn(toolsProjectId)
        .then((res) => { if (alive) setToolsStudioTemplates(res) })
        .catch((err) => { if (alive) setToolsCatalogError(errorMsg(err)) })
    }
    return () => { alive = false }
  }, [toolsProjectId, toolsCatalogMode])
  useEffect(() => {
    let alive = true
    void window.nexgraph.app?.version().then((version) => { if (alive) setAppVersion(version) }).catch(() => {})
    return () => { alive = false }
  }, [])

  const loadRuntimeCapabilities = useCallback(async (userTriggered = false) => {
    const inspectFn = window.nexgraph.agent?.runtimeCapabilities
    if (typeof inspectFn !== 'function') return
    setRuntimeLoading(true)
    setRuntimeError(null)
    try {
      const list = await window.nexgraph.project.list()
      const pid = list[0]?.project_id
      if (!pid) {
        setRuntimeReport(null)
        return
      }
      const report = await inspectFn(pid)
      setRuntimeReport(report)
    } catch (e) {
      if (userTriggered) setRuntimeError(errorMsg(e))
    } finally {
      setRuntimeLoading(false)
    }
  }, [])

  const load = useCallback(async () => {
    const currentSettings = window.nexgraph.ai.getSettings().then(setSettings).catch((e) => {
      setSettings(null)
      setError(errorMsg(e))
    })
    try {
      const a = window.nexgraph.auth
      const [providers, models] = await Promise.all([a.list(), a.models()])
      setProviders(providers)
      setProvidersLoaded(true)
      setModels(models)
      const apiKeyProviders = providers.filter((p) => !p.custom && (p.authMethods?.includes('api_key') ?? true))
      setKeyProvider((prev) => (prev && apiKeyProviders.some((p) => p.id === prev) ? prev : (apiKeyProviders.find((p) => p.hasKey)?.id || apiKeyProviders[0]?.id || '')))
    } catch (e) {
      setProvidersLoaded(true)
      setError(errorMsg(e))
    }
    await currentSettings
  }, [])

  useEffect(() => { void load() }, [load])

  useEffect(() => {
    // Catalog model đổi ở main (refresh nền sau khi lưu key): tải lại để bộ chọn thấy model mới
    // mà không phải đóng/mở lại Cài đặt. Listener huỷ khi unmount.
    return window.nexgraph.auth.onModelsChanged(() => { void load() })
  }, [load])

  useEffect(() => {
    // Sự kiện đăng nhập gửi cho cả cửa sổ: bỏ qua lượt do hộp Kết nối nhanh khởi động.
    const offEvent = window.nexgraph.auth.onEvent((e) => loginPending.current && setLoginEvent(e.type === 'progress' ? null : e))
    const offPrompt = window.nexgraph.auth.onPrompt((p) => {
      if (!loginPending.current) return
      setLoginPrompt(p)
      setPromptInput('')
    })
    // Thông báo ngoài luồng đăng nhập (ví dụ Đăng xuất không nạp lại được key) — không phụ thuộc loginPending.
    const offNotice = window.nexgraph.auth.onNotice((n) => pushToast(tr(n.message)))
    return () => {
      offEvent()
      offPrompt()
      offNotice()
      if (loginPending.current) void window.nexgraph.auth.loginCancel()
    }
  }, [pushToast])

  const run = async (fn: () => Promise<void>, okMessage?: string) => {
    if (operation.current) return
    operation.current = true
    setWorking(true)
    setToasts([])
    setError(null)
    setTestResult(null)
    try {
      await fn()
      if (okMessage) pushToast(okMessage)
      await load()
    } catch (e) {
      setError(errCode(e) === 'no_keychain' ? msg('Kho khoá an toàn của hệ điều hành không khả dụng. Không thể lưu thông tin đăng nhập AI.') : errorMsg(e))
    } finally {
      operation.current = false
      setWorking(false)
    }
  }

  const saveKey = () => void run(async () => {
    await window.nexgraph.auth.setKey(keyProvider, keyInput)
    setKeyInput('')
  }, vi.accounts.saved)

  const removeKey = () => void run(async () => {
    await window.nexgraph.auth.removeKey(keyProvider)
    setKeyInput('')
  }, vi.accounts.saved)

  const saveCustom = () => void run(async () => {
    const { id, label, baseUrl, model, apiKey } = custom
    const contextWindow = parseContextWindow(custom.contextWindow)
    if (contextWindow.invalid) return
    await window.nexgraph.auth.saveCustom({ id, label, baseUrl, model, ...(contextWindow.value ? { contextWindow: contextWindow.value } : {}) }, apiKey === '' ? undefined : apiKey)
    await window.nexgraph.auth.selectModel(id, model)
    setCustom(EMPTY_CUSTOM)
  }, vi.accounts.saved)

  const removeCustom = (id: string) => void run(async () => {
    await window.nexgraph.auth.removeCustom(id)
  }, vi.accounts.saved)

  const login = (providerId: string) => void run(async () => {
    setLoginProvider(providerId)
    setLoginEvent(null)
    loginPending.current = true
    try {
      await window.nexgraph.auth.login(providerId)
    } finally {
      loginPending.current = false
      setLoginProvider(null)
      setLoginPrompt(null)
    }
  })

  const loginCancel = () => void window.nexgraph.auth.loginCancel().catch((e) => setError(errorMsg(e)))

  const answerPrompt = (value: string | null) => {
    setLoginPrompt(null)
    if (loginPrompt) void window.nexgraph.auth.promptReply(loginPrompt.id, value).catch((e) => setError(errorMsg(e)))
  }

  const test = async () => {
    if (operation.current) return
    operation.current = true
    setTesting(true)
    setError(null)
    setTestResult(null)
    try {
      const r = await window.nexgraph.auth.test()
      // Cửa sổ ngữ cảnh nhỏ hơn system prompt + công cụ: kết nối được nhưng không chat được, cảnh báo ngay tại đây.
      setTestResult({ message: r.ok ? msg('Kết nối được') : errorMsg(r.message), detail: r.detail, contextWarning: r.contextWarning })
    } catch (e) {
      setTestResult({ message: errorMsg(e) })
    } finally {
      operation.current = false
      setTesting(false)
    }
  }

  const selected = settings?.model ?? ''
  const keyTarget = providers.find((p) => p.id === keyProvider)
  const customs = providers.filter((p) => p.custom)
  const busy = working || testing
  const oauthProviders = providers.filter((p) => p.oauth && !p.custom && p.id !== 'anthropic')
  const oauthStorageIssue = oauthProviders.find((p) => p.oauthStorageIssue)?.oauthStorageIssue
  const selectedModel = models.find((m) => m.provider === settings?.provider && m.id === settings.model)

  const q = query.trim().toLocaleLowerCase('vi')
  const shows = (id: keyof typeof SECTION_WORDS) => !q || SECTION_WORDS[id]().toLocaleLowerCase('vi').includes(q)
  const pages = PAGES().filter((page) => page.sections.some(shows))
  // Bấm danh mục thì giữ mục đó sáng dù trang cuối quá ngắn để cuộn tới đỉnh.
  const jumped = useRef(0)
  const contentRef = useRef<HTMLDivElement>(null)
  const goTo = useCallback((id: string) => {
    setActivePage(id)
    jumped.current = Date.now()
    const target = document.getElementById(`settings-${id}`)
    const container = contentRef.current
    if (target && container) {
      const padTop = Number.parseFloat(window.getComputedStyle(container).scrollPaddingTop || '0') || 0
      const delta = target.getBoundingClientRect().top - container.getBoundingClientRect().top
      container.scrollTop = Math.max(0, container.scrollTop + delta - padTop)
    } else {
      target?.scrollIntoView?.({ block: 'start' })
    }
  }, [])
  useEffect(() => { if (initialPage) goTo(initialPage) }, [initialPage, goTo])
  useEffect(() => {
    if (initialKeymapQuery !== undefined) {
      setQuery('')
      goTo('keymap')
    }
  }, [initialKeymapQuery, goTo])
  // Đánh dấu trang đang đọc theo vị trí cuộn, như thanh trái của Wu.
  const onScroll = (event: UIEvent<HTMLDivElement>) => {
    if (Date.now() - jumped.current < 400) return
    const top = event.currentTarget.getBoundingClientRect().top + 48
    const current = [...event.currentTarget.querySelectorAll<HTMLElement>('[data-settings-page]')].filter((el) => el.getBoundingClientRect().top <= top).pop()
    if (current?.dataset.settingsPage) setActivePage(current.dataset.settingsPage)
  }

  return (
    <main className="screen settings settings-wu">
      <nav className="settings-nav" aria-label={tr('Mục cài đặt')}>
        <button type="button" className="settings-back" onClick={onBack}>{backLabel}</button>
        <label className="settings-search"><Icon name="search" size={14} />
          <input ref={searchInputRef} type="search" aria-label={tr('Tìm cài đặt')} placeholder={tr('Tìm cài đặt…')} value={query} onChange={(e) => setQuery(e.target.value)} />
        </label>
        {pages.map((page) => <button key={page.id} type="button" className="settings-nav-item" aria-current={activePage === page.id ? 'true' : undefined} onClick={() => goTo(page.id)}>
          <Icon name={page.icon} size={15} /><span>{page.label}</span>
        </button>)}
      </nav>
      <div className="settings-content" ref={contentRef} onScroll={onScroll}>
      {error && <p role="alert" className="inline-message error">{msgText(error)}</p>}
      {toasts.length > 0 && <div className="toast-stack">
        {toasts.map((t) => <Toast key={t.id} message={t.message} tone={t.tone} onDismiss={() => dismissToast(t.id)} />)}
      </div>}
      {pages.length === 0 && <div className="settings-empty"><strong>{tr('Không có kết quả')}</strong><span className="muted">{tr('Không có cài đặt nào khớp “{query}”', { query: query.trim() })}</span></div>}

      {pages.some((p) => p.id === 'appearance') && <h1 id="settings-appearance" data-settings-page="appearance" className="settings-page-title">{tr('Giao diện')}</h1>}
      {shows('language') && <section className="settings-section" aria-labelledby="settings-language-title">
        <h2 id="settings-language-title">{tr('Ngôn ngữ')}</h2>
        <div className="settings-row">
          <div><label htmlFor="settings-locale">{tr('Ngôn ngữ giao diện')}</label><p>{tr('Đổi ngay, không cần khởi động lại.')}</p></div>
          <select id="settings-locale" value={locale} onChange={(e) => setLocale(e.target.value === 'en' ? 'en' : 'vi')}>
            <option value="vi">{tr('Tiếng Việt')}</option>
            <option value="en">{tr('English')}</option>
          </select>
        </div>
      </section>}
      {shows('theme') && <section className="settings-section" aria-labelledby="settings-theme-title">
        <h2 id="settings-theme-title">{tr('Chủ đề màu')}</h2>
        <div className="settings-row">
          <div><label htmlFor="settings-theme">{tr('Chủ đề màu')}</label><p>{(() => {
            const themeKey = shortcutHint('theme_selector.toggle')
            const paletteKey = shortcutHint('command_palette.toggle')
            if (themeKey && paletteKey) return tr('Màu của toàn bộ app và editor. Cũng mở được bằng {themeKey} hoặc từ bảng lệnh ({paletteKey}).', { themeKey, paletteKey })
            if (themeKey) return tr('Màu của toàn bộ app và editor. Cũng mở được bằng {themeKey}.', { themeKey })
            if (paletteKey) return tr('Màu của toàn bộ app và editor. Cũng mở được từ bảng lệnh ({paletteKey}).', { paletteKey })
            return tr('Màu của toàn bộ app và editor.')
          })()}</p></div>
          <select id="settings-theme" value={themeId} onChange={(e) => setTheme(e.target.value)}>
            {THEMES.map((t) => <option key={t.id} value={t.id}>{t.name}</option>)}
          </select>
        </div>
        <div className="settings-row">
          <div><label htmlFor="settings-icon-theme">{tr('Bộ icon tệp')}</label><p>{tr('Icon dùng trong cây tệp, thẻ editor và tìm tệp.')}</p></div>
          <select id="settings-icon-theme" value={editorPrefs.iconTheme} onChange={(e) => setEditorPrefs({ iconTheme: e.target.value === 'mono' ? 'mono' : 'symbols' })}>
            <option value="symbols">{tr('Symbols (có màu)')}</option><option value="mono">{tr('Đơn sắc')}</option>
          </select>
        </div>
      </section>}
      {shows('editor') && <section className="settings-section" aria-labelledby="settings-editor-title">
        <h2 id="settings-editor-title">{tr('Trình soạn thảo')}</h2>
        <div className="settings-row">
          <div><label htmlFor="settings-font-size">{tr('Cỡ chữ editor')}</label><p>{(() => {
            const zoomIn = shortcutHint('editor.font.zoom_in')
            const zoomOut = shortcutHint('editor.font.zoom_out')
            const reset = shortcutHint('editor.font.zoom_reset')
            return zoomIn && zoomOut && reset
              ? tr('Cỡ chữ cho nội dung tệp (8–32). {zoomIn} / {zoomOut} thu phóng tạm thời, {reset} đặt lại.', { zoomIn, zoomOut, reset })
              : tr('Cỡ chữ cho nội dung tệp (8–32).')
          })()}</p></div>
          <NumberSetting id="settings-font-size" value={editorPrefs.fontSize} min={8} max={32} onChange={(fontSize) => setEditorPrefs({ fontSize })} />
        </div>
        <div className="settings-row">
          <div><label htmlFor="settings-terminal-font-size">{tr('Cỡ chữ terminal')}</label><p>{tr('Cỡ chữ trong terminal (8–32).')}</p></div>
          <NumberSetting id="settings-terminal-font-size" value={editorPrefs.terminalFontSize} min={8} max={32} onChange={(terminalFontSize) => setEditorPrefs({ terminalFontSize })} />
        </div>
        <div className="settings-row">
          <div><label htmlFor="settings-tab-size">{tr('Cỡ tab')}</label><p>{tr('Số khoảng trắng mặc định; tệp mới mở có thể tự nhận diện thụt lề.')}</p></div>
          <select id="settings-tab-size" value={editorPrefs.tabSize} onChange={(e) => setEditorPrefs({ tabSize: Number(e.target.value) as 2 | 4 | 8 })}>
            <option value={2}>2</option><option value={4}>4</option><option value={8}>8</option>
          </select>
        </div>
        <div className="settings-row">
          <div><label htmlFor="settings-wrap">{tr('Ngắt dòng')}</label><p>{tr('Ngắt dòng dài theo chiều rộng editor.')}</p></div>
          <select id="settings-wrap" value={editorPrefs.wordWrap} onChange={(e) => setEditorPrefs({ wordWrap: e.target.value === 'on' ? 'on' : 'off' })}>
            <option value="off">{tr('Tắt')}</option><option value="on">{tr('Theo khung')}</option>
          </select>
        </div>
        <div className="settings-row">
          <div><label htmlFor="settings-cursor-blink">{tr('Chớp con trỏ')}</label><p>{tr('Cho con trỏ nhấp nháy trong editor.')}</p></div>
          <button id="settings-cursor-blink" type="button" role="switch" aria-checked={editorPrefs.cursorBlink}
            className={`switch${editorPrefs.cursorBlink ? ' on' : ''}`} onClick={() => setEditorPrefs({ cursorBlink: !editorPrefs.cursorBlink })}><span /></button>
        </div>
        <div className="settings-row">
          <div><label htmlFor="settings-cursor-shape">{tr('Kiểu con trỏ')}</label><p>{tr('Hình dạng của con trỏ khi soạn thảo.')}</p></div>
          <select id="settings-cursor-shape" value={editorPrefs.cursorShape} onChange={(e) => setEditorPrefs({ cursorShape: e.target.value === 'block' || e.target.value === 'underline' ? e.target.value : 'bar' })}>
            <option value="bar">{tr('Thanh')}</option><option value="block">{tr('Khối')}</option><option value="underline">{tr('Gạch dưới')}</option>
          </select>
        </div>
        <div className="settings-row">
          <div><label htmlFor="settings-current-line-highlight">{tr('Kiểu dòng hiện tại')}</label><p>{tr('Cách làm nổi bật dòng đang có con trỏ.')}</p></div>
          <select id="settings-current-line-highlight" value={editorPrefs.currentLineHighlight} onChange={(e) => setEditorPrefs({ currentLineHighlight: e.target.value === 'none' || e.target.value === 'gutter' || e.target.value === 'line' ? e.target.value : 'all' })}>
            <option value="none">{tr('Tắt')}</option><option value="gutter">{tr('Ở lề')}</option><option value="line">{tr('Cả dòng')}</option><option value="all">{tr('Tất cả')}</option>
          </select>
        </div>
        <div className="settings-row">
          <div><label htmlFor="settings-selection-highlight">{tr('Tô sáng vùng chọn')}</label><p>{tr('Làm nổi bật các đoạn trùng với vùng đang chọn.')}</p></div>
          <button id="settings-selection-highlight" type="button" role="switch" aria-checked={editorPrefs.selectionHighlight}
            className={`switch${editorPrefs.selectionHighlight ? ' on' : ''}`} onClick={() => setEditorPrefs({ selectionHighlight: !editorPrefs.selectionHighlight })}><span /></button>
        </div>
        <div className="settings-row">
          <div><label htmlFor="settings-auto-signature-help">{tr('Gợi ý chữ ký tự động')}</label><p>{tr('Hiện gợi ý tham số khi gõ lời gọi hàm.')}</p></div>
          <button id="settings-auto-signature-help" type="button" role="switch" aria-checked={editorPrefs.autoSignatureHelp}
            className={`switch${editorPrefs.autoSignatureHelp ? ' on' : ''}`} onClick={() => setEditorPrefs({ autoSignatureHelp: !editorPrefs.autoSignatureHelp })}><span /></button>
        </div>
        <div className="settings-row">
          <div><label htmlFor="settings-hover">{tr('Hiện thông tin khi di chuột')}</label><p>{tr('Hiện thông tin định nghĩa và tài liệu khi rê chuột vào mã.')}</p></div>
          <button id="settings-hover" type="button" role="switch" aria-checked={editorPrefs.hoverEnabled}
            className={`switch${editorPrefs.hoverEnabled ? ' on' : ''}`} onClick={() => setEditorPrefs({ hoverEnabled: !editorPrefs.hoverEnabled })}><span /></button>
        </div>
        <div className="settings-row">
          <div><label htmlFor="settings-inline-diagnostics">{tr('Chẩn đoán ngay trong dòng')}</label><p>{tr('Hiện lỗi và cảnh báo ngay dưới dòng mã.')}</p></div>
          <button id="settings-inline-diagnostics" type="button" role="switch" aria-checked={editorPrefs.inlineDiagnostics}
            className={`switch${editorPrefs.inlineDiagnostics ? ' on' : ''}`} onClick={() => setEditorPrefs({ inlineDiagnostics: !editorPrefs.inlineDiagnostics })}><span /></button>
        </div>
        <div className="settings-row">
          <div><label htmlFor="settings-format-save">{tr('Định dạng khi lưu')}</label><p>{tr('Định dạng tệp trước khi lưu nếu có formatter cho ngôn ngữ đó.')}</p></div>
          <button id="settings-format-save" type="button" role="switch" aria-checked={editorPrefs.formatOnSave}
            className={`switch${editorPrefs.formatOnSave ? ' on' : ''}`} onClick={() => setEditorPrefs({ formatOnSave: !editorPrefs.formatOnSave })}><span /></button>
        </div>
        <div className="settings-row">
          <div><label htmlFor="settings-auto-save">{tr('Tự lưu')}</label><p>{tr('Khi nào lưu các thay đổi trong editor.')}</p></div>
          <select id="settings-auto-save" value={editorPrefs.autoSave} onChange={(e) => setEditorPrefs({ autoSave: e.target.value === 'afterDelay' || e.target.value === 'onFocusChange' ? e.target.value : 'off' })}>
            <option value="off">{tr('Tắt')}</option><option value="afterDelay">{tr('Sau khi dừng gõ')}</option><option value="onFocusChange">{tr('Khi rời editor')}</option>
          </select>
        </div>
        {editorPrefs.autoSave === 'afterDelay' && <div className="settings-row">
          <div><label htmlFor="settings-auto-save-delay">{tr('Thời gian chờ (ms)')}</label><p>{tr('Lưu sau khoảng thời gian không gõ.')}</p></div>
          <NumberSetting id="settings-auto-save-delay" value={editorPrefs.autoSaveDelay} min={1} max={2147483647} onChange={(autoSaveDelay) => setEditorPrefs({ autoSaveDelay })} />
        </div>}
        <div className="settings-row">
          <div><label htmlFor="settings-vim">{tr('Chế độ Vim')}</label><p>{tr('Phím kiểu Vim trong editor (normal/insert/visual); trạng thái hiện ở thanh dưới. Bật/tắt cũng được từ bảng lệnh.')}</p></div>
          <button id="settings-vim" type="button" role="switch" aria-checked={vimMode} className={`switch${vimMode ? ' on' : ''}`} onClick={() => setVimMode(!vimMode)}><span /></button>
        </div>
      </section>}

      {pages.some((p) => p.id === 'keymap') && <h1 id="settings-keymap" data-settings-page="keymap" className="settings-page-title">{tr('Phím tắt')}</h1>}
      {shows('keymap') && <section className="settings-section" aria-label={tr('Phím tắt')}>
        <p className="muted">{(() => {
          const chord = shortcutHint('theme_selector.toggle') || shortcutHint('keymap.open')
          return chord
            ? tr('Bấm Đổi hoặc bấm đúp một dòng rồi nhấn tổ hợp mới; hợp âm hai bước như {chord} cũng được. Một phím chỉ thuộc một lệnh.', { chord })
            : tr('Bấm Đổi hoặc bấm đúp một dòng rồi nhấn tổ hợp mới; hỗ trợ hợp âm hai bước. Một phím chỉ thuộc một lệnh.')
        })()}</p>
        <KeymapEditor initialQuery={initialKeymapQuery} onRecordingChange={setIsRecordingKeymap} />
      </section>}

      {pages.some((p) => p.id === 'panels') && <h1 id="settings-panels" data-settings-page="panels" className="settings-page-title">{tr('Bảng')}</h1>}
      {shows('chat') && <section className="settings-section" aria-labelledby="settings-chat-title">
        <h2 id="settings-chat-title">{tr('Khung chat AI')}</h2>
        <div className="settings-row">
          <div><label htmlFor="settings-chat-dock">{tr('Vị trí')}</label><p>{(() => {
            const key = shortcutHint('agent.toggle')
            return key
              ? tr('Bên trái dùng chung chỗ với cây tệp; bên phải đứng cạnh cây tệp. Ẩn/hiện bằng {key}.', { key })
              : tr('Bên trái dùng chung chỗ với cây tệp; bên phải đứng cạnh cây tệp.')
          })()}</p></div>
          <select id="settings-chat-dock" value={chatDock} onChange={(e) => setChatDock(e.target.value === 'right' ? 'right' : 'left')}>
            <option value="left">{tr('Bên trái (gọn)')}</option>
            <option value="right">{tr('Bên phải')}</option>
          </select>
        </div>
        <div className="settings-row">
          <div><label htmlFor="settings-chat-width">{tr('Độ rộng (px)')}</label><p>{tr('Độ rộng khung chat ({min}–{max}); cũng kéo được thanh chia cạnh khung.', { min: CHAT_WIDTH.min, max: CHAT_WIDTH.max })}</p></div>
          <NumberSetting id="settings-chat-width" value={chatWidth} min={CHAT_WIDTH.min} max={CHAT_WIDTH.max} onChange={setChatWidth} />
        </div>
      </section>}
      {shows('layout') && <section className="settings-section" aria-labelledby="settings-layout-title">
        <h2 id="settings-layout-title">{tr('Bố cục')}</h2>
        <div className="settings-row">
          <div><label htmlFor="settings-terminal-height">{tr('Chiều cao terminal (px)')}</label><p>{tr('Chiều cao panel terminal ở dưới ({min}–{max}, không vượt quá cửa sổ); cũng kéo được thanh chia phía trên terminal.', { min: TERMINAL_HEIGHT.min, max: TERMINAL_HEIGHT.max })}</p></div>
          <NumberSetting id="settings-terminal-height" value={terminalHeight} min={TERMINAL_HEIGHT.min} max={TERMINAL_HEIGHT.max} onChange={setTerminalHeight} />
        </div>
        <div className="settings-row">
          <div><label htmlFor="settings-explorer-open">{tr('Mở sẵn cây tệp')}</label><p>{tr('Vào dự án thì hiện sẵn cây tệp ở bên trái. Áp dụng từ lần mở dự án tiếp theo.')}</p></div>
          <button id="settings-explorer-open" type="button" role="switch" aria-checked={explorerOpen} className={`switch${explorerOpen ? ' on' : ''}`} onClick={() => setExplorerOpen(!explorerOpen)}><span /></button>
        </div>
        <div className="settings-row">
          <div><label htmlFor="settings-status-bar">{tr('Hiện thanh trạng thái')}</label><p>{tr('Thanh dưới cùng: trạng thái engine, vị trí con trỏ, ngôn ngữ, kiểu xuống dòng. Engine lỗi thì thanh vẫn hiện để còn nút Khởi động lại.')}</p></div>
          <button id="settings-status-bar" type="button" role="switch" aria-checked={statusBar} className={`switch${statusBar ? ' on' : ''}`} onClick={() => setStatusBar(!statusBar)}><span /></button>
        </div>
        <div className="settings-status-items">
          <h3>{tr('Mục thanh trạng thái')}</h3>
          {STATUS_ITEMS.map(({ id, label }) => {
            const shown = !hiddenStatusItems.has(id)
            return <div className="settings-row" key={id}>
              <div><label htmlFor={`settings-status-${id}`}>{tr(label)}</label></div>
              <button id={`settings-status-${id}`} type="button" role="switch" aria-checked={shown} className={`switch${shown ? ' on' : ''}`} onClick={() => setStatusItemHidden(id, shown)}><span /></button>
            </div>
          })}
        </div>
      </section>}

      {pages.some((p) => p.id === 'vcs') && <h1 id="settings-vcs" data-settings-page="vcs" className="settings-page-title">{tr('Quản lý phiên bản')}</h1>}
      {shows('blame') && <section className="settings-section" aria-labelledby="settings-blame-title">
        <h2 id="settings-blame-title">{tr('Blame từng dòng')}</h2>
        <div className="settings-row">
          <div><label htmlFor="settings-blame">{tr('Hiện blame')}</label><p>{tr('Tác giả và thời điểm sửa dòng có con trỏ, hiện mờ ở cuối dòng khi tệp không có thay đổi chưa lưu. Bật/tắt cũng được từ bảng lệnh.')}</p></div>
          <button id="settings-blame" type="button" role="switch" aria-checked={blameOn} className={`switch${blameOn ? ' on' : ''}`} onClick={() => setBlame(!blameOn)}><span /></button>
        </div>
        {blameOn && <>
          <div className="settings-row">
            <div><label htmlFor="settings-blame-delay">{tr('Độ trễ (ms)')}</label><p>{tr('Chờ con trỏ đứng yên trên dòng bấy lâu rồi mới hiện blame (0–5000); 0 là hiện ngay.')}</p></div>
            <NumberSetting id="settings-blame-delay" value={editorPrefs.blameDelay} min={0} max={5000} onChange={(blameDelay) => setEditorPrefs({ blameDelay })} />
          </div>
          <div className="settings-row">
            <div><label htmlFor="settings-blame-summary">{tr('Kèm tóm tắt commit')}</label><p>{tr('Thêm dòng đầu thông điệp commit sau tên tác giả và thời điểm.')}</p></div>
            <button id="settings-blame-summary" type="button" role="switch" aria-checked={editorPrefs.blameSummary}
              className={`switch${editorPrefs.blameSummary ? ' on' : ''}`} onClick={() => setEditorPrefs({ blameSummary: !editorPrefs.blameSummary })}><span /></button>
          </div>
        </>}
      </section>}

      {pages.some((p) => p.id === 'agent') && <h1 id="settings-agent" data-settings-page="agent" className="settings-page-title">{tr('Trợ lý AI')}</h1>}
      {shows('profiles') && <section className="settings-section" aria-labelledby="settings-profiles-title">
        <h2 id="settings-profiles-title">{tr('Hồ sơ trợ lý')}</h2>
        <p className="muted">{tr('Ba hồ sơ dựng sẵn là Hỏi, Kế hoạch và Sửa. Hồ sơ tự tạo chọn một chế độ nền rồi tắt bớt tool (ví dụ Sửa nhưng không chạy lệnh); hồ sơ hiện cạnh ba chế độ ở chân khung chat. Mọi thao tác ghi vẫn phải được duyệt.')}</p>
        <ProfileEditor />
      </section>}

      {shows('notify') && <section className="settings-section" aria-labelledby="settings-notify-title">
        <h2 id="settings-notify-title">{tr('Khi trợ lý xong')}</h2>
        <p className="muted">{tr('Chỉ báo khi cửa sổ NexGraph không được chọn (đang ở ứng dụng khác hoặc đã thu nhỏ). Báo khi trợ lý trả lời xong, gặp lỗi hoặc chờ bạn duyệt thay đổi.')}</p>
        <div className="settings-row">
          <div><label htmlFor="settings-agent-notify">{tr('Thông báo hệ thống')}</label><p>{tr('Hiện thông báo của hệ điều hành; bấm vào để quay lại NexGraph.')}</p></div>
          <button id="settings-agent-notify" type="button" role="switch" aria-checked={notifyPrefs.notify} className={`switch${notifyPrefs.notify ? ' on' : ''}`} onClick={() => setNotifyPrefs({ notify: !notifyPrefs.notify })}><span /></button>
        </div>
        <div className="settings-row">
          <div><label htmlFor="settings-agent-sound">{tr('Âm thanh')}</label><p>{tr('Phát một tiếng chuông ngắn, riêng cho xong, lỗi và chờ duyệt.')}</p></div>
          <button id="settings-agent-sound" type="button" role="switch" aria-checked={notifyPrefs.sound} className={`switch${notifyPrefs.sound ? ' on' : ''}`} onClick={() => setNotifyPrefs({ sound: !notifyPrefs.sound })}><span /></button>
        </div>
      </section>}

      {pages.some((p) => p.id === 'tools') && <h1 id="settings-tools" data-settings-page="tools" className="settings-page-title">{tr('Công cụ')}</h1>}
      {shows('tools') && <section className="settings-section" aria-labelledby="settings-tools-title">
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <h2 id="settings-tools-title">{tr('Danh mục công cụ & Query Studio')}</h2>
          <div className="row" style={{ gap: 8, flexWrap: 'wrap' }}>
            {evalProjects.length > 0 && (
              <label className="field" style={{ margin: 0, minWidth: 0 }}>
                <span className="sr-only">{tr('Chọn dự án cho công cụ')}</span>
                <select
                  aria-label={tr('Chọn dự án cho công cụ')}
                  value={toolsProjectId}
                  onChange={(e) => setToolsProjectId(e.target.value)}
                >
                  {evalProjects.map((p) => (
                    <option key={p.project_id} value={p.project_id}>{p.name}</option>
                  ))}
                </select>
              </label>
            )}
            <label className="field" style={{ margin: 0, minWidth: 0 }}>
              <span className="sr-only">{tr('Xem theo chế độ trợ lý')}</span>
              <select
                aria-label={tr('Xem theo chế độ trợ lý')}
                value={toolsCatalogMode}
                onChange={(e) => setToolsCatalogMode(e.target.value as 'ask' | 'plan' | 'edit')}
              >
                <option value="ask">{tr('Chế độ Hỏi (chỉ đọc)')}</option>
                <option value="plan">{tr('Chế độ Kế hoạch (chỉ đọc)')}</option>
                <option value="edit">{tr('Chế độ Sửa (cần duyệt)')}</option>
              </select>
            </label>
          </div>
        </div>
        <p className="muted">
          {tr('Tác tử con (subagent): BẬT chỉ đọc (nexgraph_reader · cô lập 3 tầng: gỡ general/explore, depth=1, steps=8, 0 quyền ghi/lệnh/mạng).')}
        </p>
        {toolsCatalogError && <p role="alert" className="inline-message error">{msgText(toolsCatalogError)}</p>}
        {(() => {
          const saveStudioFn = toolsProjectId ? window.nexgraph.agent?.queryStudioSave : undefined
          const delStudioFn = toolsProjectId ? window.nexgraph.agent?.queryStudioDelete : undefined
          const copyToolSnippet = (snippet: string) => {
            const text = snippet.trim()
            if (!text) return
            if (!navigator.clipboard?.writeText) {
              pushToast(tr('Không truy cập được clipboard để sao chép “{text}”.', { text }), 'error')
              return
            }
            void navigator.clipboard.writeText(text).then(
              () => pushToast(tr('Đã sao chép “{text}” — dán vào ô nhập của Nex.', { text }), 'success'),
              () => pushToast(tr('Không sao chép được “{text}”.', { text }), 'error')
            )
          }
          return (
            <div style={{ maxWidth: '100%' }}>
              <ToolCatalogPopover
                open
                embedded
                mode={toolsCatalogMode}
                allowCommands={toolsAllowCommands}
                subagentEnabled
                projectId={toolsProjectId || undefined}
                entries={toolsCatalogEntries}
                templates={toolsStudioTemplates}
                onInsert={copyToolSnippet}
                onInsertCatalog={copyToolSnippet}
                onSaveTemplate={toolsProjectId && typeof saveStudioFn === 'function'
                  ? async (draft) => {
                      const saved = await saveStudioFn(toolsProjectId, draft)
                      setToolsStudioTemplates((prev) => [saved, ...(prev ?? []).filter((t) => t.id !== saved.id)])
                      return saved
                    }
                  : undefined}
                onDeleteTemplate={toolsProjectId && typeof delStudioFn === 'function'
                  ? async (tid) => {
                      await delStudioFn(toolsProjectId, tid)
                      setToolsStudioTemplates((prev) => (prev ?? []).filter((t) => t.id !== tid))
                    }
                  : undefined}
              />
            </div>
          )
        })()}
      </section>}

      {pages.some((p) => p.id === 'extensions') && <h1 id="settings-extensions" data-settings-page="extensions" className="settings-page-title">Extension</h1>}
      {shows('extensions') && <section className="settings-section" aria-labelledby="settings-extensions-title">
        <h2 id="settings-extensions-title">{tr('Extension đã cài')}</h2>
        <p className="muted">{tr('Extension là một thư mục có')} <code>extension.json</code>{(() => {
          const key = shortcutHint('command_palette.toggle')
          return key
            ? tr(', đóng góp theme (bảng màu) và lệnh (chèn văn bản hoặc chạy chuỗi lệnh có sẵn) cho bảng lệnh {key}. Extension không chạy mã trong app. Mẫu ở', { key })
            : tr(', đóng góp theme (bảng màu) và lệnh (chèn văn bản hoặc chạy chuỗi lệnh có sẵn) cho bảng lệnh. Extension không chạy mã trong app. Mẫu ở')
        })()} <code>nexgraph/examples/extension-sample</code>.</p>
        <ExtensionList />
      </section>}

      {pages.some((p) => p.id === 'ai') && <h1 id="settings-ai" data-settings-page="ai" className="settings-page-title">{vi.accounts.title}</h1>}
      {shows('quick') && <section className="settings-section" aria-labelledby="settings-quick-title">
        <h2 id="settings-quick-title">{tr('Kết nối nhanh')}</h2>
        <div className="settings-row">
          <div><span className="settings-label">{tr('Kết nối')}</span><p>{tr('Chọn nhà cung cấp và đăng nhập trong một hộp thoại, hoặc dùng model chạy trên máy qua Ollama.')}</p></div>
          <div className="row">
            <button type="button" className="primary" disabled={busy} onClick={() => setConnecting('oauth')}>{tr('Kết nối nhanh')}</button>
            <button type="button" disabled={busy} onClick={() => setConnecting('local')}>{tr('Kết nối Ollama local')}</button>
          </div>
        </div>
      </section>}

      {shows('apikey') && <section className="settings-section">
        <h2>{vi.accounts.apiKeyTitle}</h2>
        <p className="muted">{vi.accounts.apiKeyLead}</p>
        <label className="field">{vi.accounts.provider}
          <select value={keyProvider} disabled={busy || !providersLoaded} onChange={(e) => {
            setKeyProvider(e.target.value)
            setKeyInput('')
          }}>
            {!providersLoaded && <option value="">{tr('Đang tải nhà cung cấp…')}</option>}
            {providers.filter((p) => !p.custom && (p.authMethods?.includes('api_key') ?? true)).map((p) => <option key={p.id} value={p.id}>{p.label}</option>)}
          </select>
        </label>
        {keyTarget?.hasKey && <p className="muted">{vi.accounts.keySaved}</p>}
        {keyTarget?.description && <p className="muted small">{tr(keyTarget.description)}</p>}
        <div className="field">
          <label htmlFor="account-key">{vi.accounts.apiKey}</label>
          <input id="account-key" type="password" autoComplete="off" disabled={busy}
            value={keyInput} onChange={(e) => setKeyInput(e.target.value)} placeholder={keyTarget?.hasKey ? vi.accounts.keyPlaceholder : ''} />
          <div className="row">
            <button type="button" className="primary" onClick={saveKey} disabled={busy || !keyProvider || !keyInput.trim()}>{vi.accounts.saveKey}</button>
            {keyTarget?.hasKey && <button type="button" disabled={busy} onClick={removeKey}>{vi.accounts.removeKey}</button>}
          </div>
        </div>
      </section>}

      {shows('custom') && <section className="settings-section">
        <h2>{vi.accounts.customTitle}</h2>
        <p className="muted">{vi.accounts.customLead}</p>
        <p className="muted small" role="note">{vi.accounts.customSecurityNote}</p>
        <div className="direct-rest-presets" role="group" aria-label={tr('Mẫu giao thức REST trực tiếp')}>
          <span className="muted small">{tr('Giao thức REST hỗ trợ trực tiếp (không cần SDK ngoài):')}</span>
          <div className="row">
            <button type="button" disabled={busy} onClick={() => setCustom((c) => ({ ...c, baseUrl: 'https://api.openai.com/v1' }))}>
              {tr('OpenAI-compatible')}
            </button>
            <button type="button" disabled={busy} onClick={() => setCustom((c) => ({ ...c, baseUrl: 'https://api.anthropic.com/v1' }))}>
              {tr('Anthropic Messages')}
            </button>
            <button type="button" disabled={busy} onClick={() => setCustom((c) => ({ ...c, baseUrl: 'https://generativelanguage.googleapis.com/v1beta' }))}>
              {tr('Google Gemini REST')}
            </button>
          </div>
        </div>
        {customs.length > 0 && (
          <ul className="muted">
            {customs.map((c) => (
              <li key={c.id}>
                {c.label} · {c.id}
                <button type="button" className="link" disabled={busy} onClick={() => removeCustom(c.id)}>{vi.accounts.removeCustom}</button>
              </li>
            ))}
          </ul>
        )}
        <div className="field">
          <label htmlFor="custom-id">{vi.accounts.customId}</label>
          <input id="custom-id" value={custom.id} onChange={(e) => setCustom({ ...custom, id: e.target.value })} placeholder="custom-1" />
          <label htmlFor="custom-label">{vi.accounts.customLabel}</label>
          <input id="custom-label" value={custom.label} onChange={(e) => setCustom({ ...custom, label: e.target.value })} />
          <label htmlFor="custom-url">{vi.accounts.baseUrl}</label>
          <input id="custom-url" value={custom.baseUrl} onChange={(e) => setCustom({ ...custom, baseUrl: e.target.value })} placeholder="https://openrouter.ai/api/v1" />
          <label htmlFor="custom-model">{vi.accounts.customModel}</label>
          <input id="custom-model" value={custom.model} onChange={(e) => setCustom({ ...custom, model: e.target.value })} />
          <label htmlFor="custom-context">{vi.accounts.customContext}</label>
          <input id="custom-context" type="text" inputMode="numeric" autoComplete="off" aria-invalid={contextInvalid}
            aria-describedby="custom-context-hint" value={custom.contextWindow}
            onChange={(e) => setCustom({ ...custom, contextWindow: e.target.value })} placeholder="128000" />
          <p id="custom-context-hint" className="muted small">{vi.accounts.customContextHint}</p>
          {contextInvalid && <p role="alert" className="muted small">{vi.accounts.customContextInvalid}</p>}
          <label htmlFor="custom-key">{vi.accounts.customApiKey}</label>
          <input id="custom-key" type="password" autoComplete="off" value={custom.apiKey} onChange={(e) => setCustom({ ...custom, apiKey: e.target.value })} />
          <div className="row">
            <button type="button" className="primary" onClick={saveCustom}
              disabled={busy || contextInvalid || !custom.id.trim() || !custom.label.trim() || !custom.baseUrl.trim() || !custom.model.trim()}>{vi.accounts.saveCustom}</button>
          </div>
        </div>
      </section>}

      {shows('oauth') && <section className="settings-section">
        <h2>{vi.accounts.oauthTitle}</h2>
        <p className="muted">{tr('Đăng nhập ChatGPT và các tài khoản được nhà cung cấp hỗ trợ. Quyền dùng model và hạn mức tùy tài khoản. Claude trong NexGraph dùng Anthropic API key.')}</p>
        {oauthStorageIssue && <p role="status" className="muted">{oauthStorageIssue}</p>}
        {loginEvent && <p className="muted">{'userCode' in loginEvent ? `${vi.accounts.oauthUserCode}: ${loginEvent.userCode}` : 'url' in loginEvent ? loginEvent.instructions ?? loginEvent.url : loginEvent.message}</p>}
        <AuthLinks event={loginEvent} />
        {loginProvider && <div className="row"><button type="button" onClick={loginCancel}>{vi.accounts.oauthCancel}</button></div>}
        {loginPrompt && (
          <div className="field">
            <label htmlFor="oauth-answer">{loginPrompt.message}</label>
            {loginPrompt.options && loginPrompt.options.length > 0 ? (
              <div className="row">
                {loginPrompt.options.map((o) => (
                  <button type="button" className="primary" key={o.id} onClick={() => answerPrompt(o.id)}>{o.label}</button>
                ))}
              </div>
            ) : (
              <>
                <input id="oauth-answer" type={loginPrompt.kind === 'text' ? 'text' : 'password'} autoComplete="off"
                  placeholder={loginPrompt.placeholder} value={promptInput} onChange={(e) => setPromptInput(e.target.value)} />
                <div className="row">
                  <button type="button" className="primary" onClick={() => answerPrompt(promptInput)}>{vi.accounts.oauthSend}</button>
                  <button type="button" onClick={() => answerPrompt(null)}>{vi.accounts.oauthPromptCancel}</button>
                </div>
              </>
            )}
          </div>
        )}
        {oauthProviders.map((p) => (
          <div className="row settings-oauth-row" key={p.id}>
            <span className="settings-oauth-name">{p.label}</span>
            {p.loggedIn
              ? <button type="button" disabled={busy} onClick={() => void run(async () => { await window.nexgraph.auth.logout(p.id) }, vi.accounts.saved)}>{vi.accounts.oauthLogout}</button>
              : <button type="button" disabled={busy || !!p.oauthStorageIssue} onClick={() => login(p.id)}>{vi.accounts.oauthLogin}</button>}
            {p.id === 'openai' && !p.loggedIn && <button type="button" disabled={busy} onClick={() => void run(async () => {
              await window.nexgraph.auth.forgetRegistration()
            }, tr('Đã xoá đồng ý gửi mã cho OpenAI. Lần gửi tiếp theo sẽ hỏi xác nhận lại.'))}>{tr('Xoá đồng ý gửi mã OpenAI')}</button>}
          </div>
        ))}
      </section>}

      {pages.some((p) => p.id === 'model') && <h1 id="settings-model" data-settings-page="model" className="settings-page-title">{tr('Mô hình')}</h1>}
      {shows('model') && <section className="settings-section">
        <h2>{vi.accounts.modelTitle}</h2>
        <label className="field">{vi.accounts.modelTitle}
          <select disabled={busy} value={settings?.provider && selected ? `${settings.provider}/${selected}` : ''} onChange={(e) => {
            const m = models.find((x) => `${x.provider}/${x.id}` === e.target.value)
            if (m) void run(() => window.nexgraph.auth.selectModel(m.provider, m.id))
          }}>
            <option value="">{vi.accounts.modelPlaceholder}</option>
            {models.map((m) => <option key={`${m.provider}/${m.id}`} value={`${m.provider}/${m.id}`}>{m.label} ({m.provider})</option>)}
          </select>
        </label>
        {selectedModel && <p className="muted small">
          {selectedModel.contextWindow != null ? tr('Context {context} token', { context: formatNumber(selectedModel.contextWindow) }) : tr('Context: chưa xác định')}
          {' · '}
          {selectedModel.maxTokens != null ? tr('Đầu ra {output} token', { output: formatNumber(selectedModel.maxTokens) }) : tr('Đầu ra: chưa xác định')}
          {' · '}{selectedModel.pricing === 'local' ? tr('Chạy trên máy') : selectedModel.pricing === 'subscription' ? tr('Theo hạn mức tài khoản')
            : selectedModel.pricing === 'free' ? tr('Miễn phí, có quota') : selectedModel.cost?.input != null && selectedModel.cost?.output != null
              ? tr('USD / 1M token vào {input}, ra {output}', { input: selectedModel.cost.input, output: selectedModel.cost.output }) : tr('Chi phí chưa xác định')}
        </p>}

        <div className="row">
          <button type="button" disabled={busy} onClick={() => void test()}>{testing ? tr('Đang kiểm tra…') : vi.accounts.test}</button>
          {testResult && <span role="status">{msgText(testResult.message)}{testResult.contextWarning ? ` — ${tr('Mô hình chỉ có {n} token ngữ cảnh, không đủ cho system prompt + công cụ — chọn mô hình lớn hơn.', { n: formatNumber(testResult.contextWarning) })}` : ''}{testResult.detail ? ` — ${testResult.detail}` : ''}</span>}
          <button
            type="button"
            aria-expanded={runtimeOpen}
            onClick={() => {
              const next = !runtimeOpen
              setRuntimeOpen(next)
              if (next && !runtimeReport && !runtimeLoading) void loadRuntimeCapabilities(true)
            }}
          >
            {tr('Chẩn đoán runtime Nex')}
          </button>
        </div>
        {runtimeOpen && (
          <RuntimeDiagnosticsPanel
            report={runtimeReport}
            loading={runtimeLoading}
            error={runtimeError}
            hideHeading
            emptyHint={evalProjects.length === 0 ? tr('Hãy mở ít nhất một dự án để kiểm tra chẩn đoán runtime Nex.') : undefined}
            onRefresh={() => { void loadRuntimeCapabilities(true) }}
          />
        )}
      </section>}

      {pages.some((p) => p.id === 'eval') && <h1 id="settings-eval" data-settings-page="eval" className="settings-page-title">{tr('Phòng đo (Eval)')}</h1>}
      {shows('eval') && <section className="settings-section" aria-labelledby="settings-eval-title">
        <div className="row" style={{ justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
          <h2 id="settings-eval-title">{tr('Phòng đo hồi quy truy hồi (Eval)')}</h2>
          {evalProjects.length > 0 && (
            <label className="field" style={{ margin: 0, minWidth: 0 }}>
              <span className="sr-only">{tr('Chọn dự án đo Eval')}</span>
              <select
                aria-label={tr('Chọn dự án đo Eval')}
                value={evalProjectId}
                onChange={(e) => setEvalProjectId(e.target.value)}
              >
                {evalProjects.map((p) => (
                  <option key={p.project_id} value={p.project_id}>{p.name}</option>
                ))}
              </select>
            </label>
          )}
        </div>
        {evalProjectsError && (
          <div role="alert" className="inline-message error" style={{ display: 'flex', flexWrap: 'wrap', gap: 8, alignItems: 'center' }}>
            <span>{msgText(evalProjectsError)}</span>
            <button type="button" onClick={() => void loadEvalProjects()}>{tr('Thử lại')}</button>
          </div>
        )}
        {!evalProjectsError && !evalProjectId && (
          <p className="muted">{tr('Mở ít nhất một dự án đã lập chỉ mục để xem báo cáo Phòng đo (Eval).')}</p>
        )}
        {evalProjectId && <EvalMetricsSection projectId={evalProjectId} embedded />}
      </section>}

      {pages.some((p) => p.id === 'privacy') && <h1 id="settings-privacy" data-settings-page="privacy" className="settings-page-title">{vi.settings.privacyTitle}</h1>}
      {shows('privacy') && <section className="settings-section">
        <h2>{tr('Dữ liệu')}</h2>
        <p>{vi.settings.privacy1}</p>
        <p>{vi.settings.privacy2}</p>
      </section>}

      {pages.some((p) => p.id === 'about') && <h1 id="settings-about" data-settings-page="about" className="settings-page-title">{tr('Giới thiệu')}</h1>}
      {shows('about') && <section className="settings-section" aria-labelledby="settings-about-title">
        <h2 id="settings-about-title">NexGraph</h2>
        <div className="settings-row">
          <div>
            <span className="settings-label">{appVersion ? tr('Phiên bản {version}', { version: appVersion }) : tr('Đang đọc phiên bản…')}</span>
            <p>
              {updateState?.message
                ? updateState.message
                : tr('Tự kiểm tra bản mới từ GitHub Releases khi khởi động (Windows & macOS · xác thực SHA-512).')}
            </p>
            {updateState?.detail && (
              <p className={updateState.phase === 'error' ? 'settings-update-error' : 'muted small'}>{updateState.detail}</p>
            )}
            {(updateState?.phase === 'downloading' || updateState?.phase === 'verifying') && (
              <div className="settings-update-progress">
                <div className="update-banner-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(updateState.percent ?? 0)}>
                  <div className="update-banner-fill" style={{ width: `${updateState.phase === 'verifying' ? 100 : Math.round(updateState.percent ?? 0)}%` }} />
                </div>
                <span className="muted small mono">
                  {updateState.phase === 'verifying'
                    ? tr('Đang kiểm tra SHA-512…')
                    : [
                        formatUpdateBytes(updateState.transferredBytes) && formatUpdateBytes(updateState.totalBytes ?? updateState.sizeBytes)
                          ? `${formatUpdateBytes(updateState.transferredBytes)} / ${formatUpdateBytes(updateState.totalBytes ?? updateState.sizeBytes)}`
                          : `${Math.round(updateState.percent ?? 0)}%`,
                        formatUpdateSpeed(updateState.bytesPerSecond)
                      ].filter(Boolean).join(' · ')}
                </span>
              </div>
            )}
          </div>
          <div className="row settings-update-actions">
            {updateState?.phase === 'ready' ? (
              <button
                type="button"
                className="primary"
                disabled={updateState.installOnQuit === true}
                onClick={() => void window.nexgraph.update?.installAndRestart()}
              >
                {updateState.installOnQuit ? tr('Đang chuẩn bị cài đặt…') : tr('Khởi động lại & cập nhật')}
              </button>
            ) : updateState?.phase === 'available' ? (
              <>
                <button type="button" className="primary" onClick={() => void window.nexgraph.update?.download()}>
                  {updateState.canAutoInstall ? tr('Cập nhật ngay') : tr('Tải bản mới')}
                </button>
                <button type="button" onClick={() => void window.nexgraph.update?.openReleasePage()}>
                  {tr('Xem thay đổi')}
                </button>
              </>
            ) : (
              <button
                type="button"
                disabled={!window.nexgraph?.update || updateState?.phase === 'checking' || updateState?.phase === 'downloading' || updateState?.phase === 'verifying'}
                onClick={() => void window.nexgraph.update?.check()}
              >
                {updateState?.phase === 'checking' ? tr('Đang kiểm tra…') : tr('Kiểm tra cập nhật')}
              </button>
            )}
          </div>
        </div>
        <div className="settings-row">
          <div>
            <span className="settings-label">{tr('Giấy phép mã nguồn mở')}</span>
            <p>{tr('Phần mềm bên thứ ba và giấy phép đi kèm bản cài.')}</p>
          </div>
          <button type="button" disabled={!onOpenLicenses} onClick={onOpenLicenses}>{tr('Giấy phép mã nguồn mở')}</button>
        </div>
      </section>}
      </div>
      {connecting && <ConnectionDialog initialMethod={connecting} onClose={() => setConnecting(null)}
        onConnected={() => { setConnecting(null); void load() }} />}
    </main>
  )
}
