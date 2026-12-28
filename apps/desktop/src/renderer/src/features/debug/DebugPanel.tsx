import type { DebugConfigInfo, DebugVariable } from '@nexgraph/contracts/api'
import type { DebugFrameGeneration, DebugSnapshotPayload } from '@nexgraph/contracts/m5-extensions'
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { tr } from '../../i18n/strings'
import { setActiveContext, shortcutHint, useCommand, useKeybindings } from '../../shared/lib/commands'
import { Icon } from '../../shared/ui/icons'
import { getActiveEditor } from '../editor/activeEditor'
import {
  addWatch,
  attachDebugging,
  buildDebugSnapshot,
  type ConfigRef,
  clearAllBreakpoints,
  type DebugKind,
  type DebugLayoutSection,
  debugStep,
  ensureDebugListening,
  evaluateConsole,
  isSameDebugGeneration,
  MAX_RENDERER_VARS_PER_SCOPE,
  pauseDebugging,
  prepareDebugSnapshotForNex,
  removeWatch,
  restartDebugging,
  selectDebugConfig,
  selectFrame,
  setBreakpoint,
  setDebugError,
  setDebugProject,
  setDebugSectionCollapsed,
  setDebugVariableError,
  startDebugging,
  stopDebugging,
  toDebugVariableSlice,
  toggleBreakpoint,
  toggleSharedVariable,
  useDebugLayout,
  useDebugState
} from './debugState'
import './debug-panel.css'
import type { RuntimeStaticDiffResult } from '@nexgraph/contracts/m3-analysis'
import { errorMsg } from '../../shared/lib/errorText'
import { type Message, msg, msgText } from '../../shared/lib/messages'
import { type PaneSection, PaneStack } from '../../shared/ui/PaneStack'
import { RuntimeStaticDiffSection, type RuntimeTracePanelApi } from '../flows/RuntimeTraceImportPanel'
import { BreakpointForm } from './BreakpointForm'
import { TracebackInvestigationPanel, type TracebackPanelApi } from './TracebackInvestigationPanel'

export const debugKindOf = (file: string | undefined): DebugKind | null => (!file ? null : /\.(m|c)?js$/.test(file) ? 'node' : /\.py$/.test(file) ? 'python' : null)
const ADAPTER_LABEL: Record<DebugKind, string> = { node: 'js-debug (Node.js)', python: 'debugpy (Python)' }
/** Mặc định khi để trống ô Attach: Node `--inspect` ở localhost:9229, `debugpy.listen` ở 127.0.0.1:5678 (như Wu và các adapter). */
const ATTACH_DEFAULT: Record<DebugKind, { host: string; port: number }> = { node: { host: 'localhost', port: 9229 }, python: { host: '127.0.0.1', port: 5678 } }
const configKey = (config: ConfigRef) => `${config.source}\n${config.name}`
const MAX_VARIABLE_EXPAND_DEPTH = 2

type InstallStage = 'idle' | 'downloading' | 'verifying' | 'ready' | 'error'

/** Một biến; có con thì bấm để mở (chỉ tải khi mở rộng, kiểm thế hệ dừng, không nuốt lỗi). */
function VariableRow({
  variable,
  scopeName,
  depth,
  generationKey,
  frameGeneration,
  isStopped,
  selectedNames,
  onToggleShare,
  onChildError
}: {
  variable: DebugVariable
  scopeName: string
  depth: number
  generationKey: string
  frameGeneration: DebugFrameGeneration | null
  isStopped: boolean
  selectedNames: ReadonlySet<string>
  onToggleShare?: (name: string) => void
  onChildError: (err: Message) => void
}) {
  const [children, setChildren] = useState<DebugVariable[] | null>(null)
  const open = isStopped && children !== null
  const slice = useMemo(() => toDebugVariableSlice(variable, scopeName), [variable, scopeName])
  const canExpand = variable.variablesReference > 0 && depth < MAX_VARIABLE_EXPAND_DEPTH && isStopped
  const toggle = async () => {
    if (open) return setChildren(null)
    if (!canExpand || !frameGeneration) return
    const expectedGen = frameGeneration
    try {
      const next = await window.nexgraph.debug?.variables(variable.variablesReference)
      if (!isSameDebugGeneration(expectedGen)) return
      setChildren((next ?? []).slice(0, MAX_RENDERER_VARS_PER_SCOPE))
    } catch (e) {
      if (isSameDebugGeneration(expectedGen)) onChildError(errorMsg(e))
    }
  }
  const checked = depth === 0 && selectedNames.has(variable.name)
  return (
    <li>
      <div style={{ display: 'flex', alignItems: 'center', minWidth: 0 }}>
        {depth === 0 && (
          <input
            type="checkbox"
            style={{ flex: 'none', margin: '0 0 0 8px' }}
            checked={checked}
            disabled={!isStopped}
            aria-label={tr('Chọn biến {name} cho snapshot', { name: variable.name })}
            onChange={() => onToggleShare?.(variable.name)}
          />
        )}
        <button
          type="button"
          className="dbg-var"
          style={{ paddingLeft: (depth === 0 ? 4 : 10) + depth * 12, minWidth: 0 }}
          disabled={!canExpand}
          aria-expanded={canExpand ? open : undefined}
          onClick={() => void toggle()}
        >
          <span className="dbg-twisty">{canExpand ? (open ? '▾' : '▸') : ''}</span>
          <span className="dbg-var-name">{variable.name}</span>
          {slice.type && <span className="muted" style={{ fontSize: 10, flex: 'none' }}>({slice.type})</span>}
          {slice.redacted && <span className="muted" style={{ fontSize: 10, flex: 'none', color: 'var(--red, #e5484d)' }}>[{tr('Đã che')}]</span>}
          {slice.truncated && <span className="muted" style={{ fontSize: 10, flex: 'none', color: 'var(--amber, #e5c07b)' }}>[{tr('Cắt')}]</span>}
          <span className="dbg-var-value" title={slice.value_preview}>{slice.value_preview}</span>
        </button>
      </div>
      {open && (
        <ul>
          {children.map((child) => (
            <VariableRow
              key={`${generationKey}:${depth + 1}:${child.name}`}
              variable={child}
              scopeName={scopeName}
              depth={depth + 1}
              generationKey={generationKey}
              frameGeneration={frameGeneration}
              isStopped={isStopped}
              selectedNames={selectedNames}
              onChildError={onChildError}
            />
          ))}
        </ul>
      )}
    </li>
  )
}

/**
 * Bảng Gỡ lỗi kiểu Wu: chạy tệp đang mở (Node hoặc Python), F5 chạy/tiếp, F10 bước qua, F11 bước vào, ⇧F11 bước ra, ⇧F5 dừng;
 * ngăn xếp gọi, biến theo phạm vi, danh sách điểm dừng và đầu ra. Phiên nằm ở state/debugState nên đóng bảng không mất phiên.
 */
export function DebugPanel({
  projectId,
  target,
  onOpenFile,
  onOpenFlow,
  tracebackApi,
  runtimeTraceApi,
  initialRuntimeDiff = null,
  onAskNex,
  onSendDebugSnapshot
}: {
  projectId: string
  target?: string
  onOpenFile: (file: string, line: number) => void
  onOpenFlow?: (flowId: number) => void
  tracebackApi?: TracebackPanelApi
  runtimeTraceApi?: RuntimeTracePanelApi
  initialRuntimeDiff?: RuntimeStaticDiffResult | null
  onAskNex?: (prompt: string, opts?: { mode?: 'ask' | 'plan' | 'edit'; snapshot?: DebugSnapshotPayload }) => void
  onSendDebugSnapshot?: (payload: DebugSnapshotPayload, prompt: string) => void | Promise<void>
}) {
  const api = window.nexgraph.debug
  const debug = useDebugState()
  const [installed, setInstalled] = useState<Record<DebugKind, boolean> | null>(null)
  const [installStage, setInstallStage] = useState<InstallStage>('idle')
  const [adapterError, setAdapterError] = useState<Message | null>(null)
  const [editing, setEditing] = useState<{ file: string; line: number } | null>(null)
  const [watch, setWatch] = useState('')
  const [expression, setExpression] = useState('')
  const [history, setHistory] = useState<string[]>([])
  const [historyIndex, setHistoryIndex] = useState(0)
  const [draft, setDraft] = useState('')
  const [configs, setConfigs] = useState<DebugConfigInfo[] | null>(null)
  const [configError, setConfigError] = useState<Message | null>(null)
  const [attachKind, setAttachKind] = useState<DebugKind>('node')
  const [attachHost, setAttachHost] = useState('')
  const [attachPort, setAttachPort] = useState('')
  const [tracebackOpen, setTracebackOpen] = useState(false)
  const [diffOpen, setDiffOpen] = useState(false)
  const [runtimeDiff, setRuntimeDiff] = useState<RuntimeStaticDiffResult | null>(initialRuntimeDiff)
  const [diffLoading, setDiffLoading] = useState(false)
  const [diffError, setDiffError] = useState<Message | null>(null)
  const [snapshotSent, setSnapshotSent] = useState<{ key: string; note: Message } | null>(null)
  const loadConfigs = useCallback(
    () => api?.configs?.(projectId).then((list) => { setConfigs(list); setConfigError(null) }, (e: unknown) => setConfigError(errorMsg(e))),
    [api, projectId]
  )
  const output = useRef<HTMLPreElement>(null)
  const consoleInputRef = useRef<HTMLInputElement>(null)
  const [focusConsoleSeq, setFocusConsoleSeq] = useState(0)
  useKeybindings()
  const kind = debugKindOf(target)
  const layout = useDebugLayout(kind ?? 'node')
  useEffect(() => {
    setDebugProject(projectId)
    setEditing(null)
    setHistory([])
    setHistoryIndex(0)
    setDraft('')
    setSnapshotSent(null)
    setDiffError(null)
    setRuntimeDiff(initialRuntimeDiff)
  }, [projectId, initialRuntimeDiff])
  useEffect(() => {
    void api
    ensureDebugListening()
  }, [api])
  useEffect(() => {
    let alive = true
    void api?.adapterStatus?.().then(
      (next) => {
        if (!alive) return
        setInstalled(next)
        setAdapterError(null)
      },
      (e: unknown) => {
        if (!alive) return
        setAdapterError(errorMsg(e))
      }
    )
    return () => { alive = false }
  }, [api])
  useEffect(() => {
    void debug.output
    if (!layout.collapsed.console && output.current) output.current.scrollTop = output.current.scrollHeight
  }, [debug.output, layout.collapsed.console])
  useEffect(() => {
    setRuntimeDiff(initialRuntimeDiff)
  }, [initialRuntimeDiff])
  const loadRuntimeDiff = useCallback(async () => {
    const winDebug = (window as unknown as { nexgraph?: { debug?: Record<string, unknown> } }).nexgraph?.debug
    const fn = runtimeTraceApi?.runtimeDiff ?? (typeof winDebug?.runtimeDiff === 'function'
      ? (winDebug.runtimeDiff as NonNullable<RuntimeTracePanelApi['runtimeDiff']>)
      : undefined)
    if (!fn) {
      setDiffError(msg('Chức năng so sánh tĩnh và vết chạy chưa sẵn sàng.'))
      return
    }
    setDiffLoading(true)
    setDiffError(null)
    try {
      setRuntimeDiff(await fn(projectId))
    } catch (e) {
      setDiffError(errorMsg(e))
    } finally {
      setDiffLoading(false)
    }
  }, [projectId, runtimeTraceApi])
  useEffect(() => { void loadConfigs() }, [loadConfigs])
  // Cấu hình đã chọn không còn trong tệp (đổi tên, xoá): bỏ chọn để F5 không chạy cấu hình không tồn tại.
  useEffect(() => {
    const chosen = debug.config
    if (configs && chosen && !configs.some((item) => configKey(item) === configKey(chosen))) selectDebugConfig(null)
  }, [configs, debug.config])

  const selectedNames = useMemo(() => new Set(debug.sharedVarNames), [debug.sharedVarNames])
  const snapshotPreview = useMemo(() => {
    void debug.status
    void debug.frameGeneration
    void debug.scopes
    void debug.sharedVarNames
    return buildDebugSnapshot()
  }, [debug.status, debug.frameGeneration, debug.scopes, debug.sharedVarNames])

  const generationKey = debug.frameGeneration
    ? `${debug.frameGeneration.session_id}:${debug.frameGeneration.generation}:${debug.frameGeneration.thread_id}:${debug.frameGeneration.frame_id}`
    : 'none'

  useEffect(() => {
    setActiveContext({
      debugStatus: debug.status === 'stopped' ? 'stopped' : debug.status === 'idle' ? 'idle' : 'running'
    })
  }, [debug.status])

  const focusConsole = useCallback(() => {
    if (layout.collapsed.console) setDebugSectionCollapsed(kind ?? 'node', 'console', false)
    setFocusConsoleSeq((n) => n + 1)
  }, [kind, layout.collapsed.console])

  useEffect(() => {
    if (focusConsoleSeq === 0 || layout.collapsed.console) return
    consoleInputRef.current?.focus()
  }, [focusConsoleSeq, layout.collapsed.console])

  const handleSendSnapshot = useCallback(async () => {
    const prepared = prepareDebugSnapshotForNex()
    if (!prepared.ok) return
    try {
      await onSendDebugSnapshot?.(prepared.payload, prepared.prompt)
      onAskNex?.(prepared.prompt, { mode: 'ask', snapshot: prepared.payload })
      setSnapshotSent({
        key: `${projectId}:${generationKey}`,
        note: msg('Đã gửi @debug.snapshot ({names}) · gen #{gen}', {
          names: prepared.payload.shared_names.join(', '),
          gen: prepared.payload.generation.generation
        })
      })
    } catch (e) {
      setDebugError(errorMsg(e))
    }
  }, [projectId, generationKey, onSendDebugSnapshot, onAskNex])

  const addSelectionToWatch = useCallback(() => {
    const activeEd = getActiveEditor()
    const expr = activeEd?.handle.getSelection?.()?.text?.trim() || activeEd?.handle.getWordAtCursor?.()?.trim() || ''
    if (expr) addWatch(expr)
  }, [])

  const debugActionsRef = useRef({
    focusConsole: () => {},
    sendSnapshot: async () => {},
    openTraceback: () => {}
  })
  debugActionsRef.current = {
    focusConsole,
    sendSnapshot: handleSendSnapshot,
    openTraceback: () => setTracebackOpen(true)
  }

  useCommand('debug.focus_console', () => debugActionsRef.current.focusConsole(), !!api)
  useCommand('debug.send_snapshot', () => { void debugActionsRef.current.sendSnapshot() }, !!api && debug.status === 'stopped')
  useCommand('debug.open_traceback', () => debugActionsRef.current.openTraceback(), !!api)
  useCommand('debug.add_watch', addSelectionToWatch, !!api)

  useEffect(() => {
    if (!api) return
    const onFocusConsole = () => debugActionsRef.current.focusConsole()
    const onSendSnapshot = () => { void debugActionsRef.current.sendSnapshot() }
    const onOpenTraceback = () => debugActionsRef.current.openTraceback()
    window.addEventListener('nexgraph:debug-focus-console', onFocusConsole)
    window.addEventListener('nexgraph:debug-send-snapshot', onSendSnapshot)
    window.addEventListener('nexgraph:debug-open-traceback', onOpenTraceback)
    return () => {
      window.removeEventListener('nexgraph:debug-focus-console', onFocusConsole)
      window.removeEventListener('nexgraph:debug-send-snapshot', onSendSnapshot)
      window.removeEventListener('nexgraph:debug-open-traceback', onOpenTraceback)
    }
  }, [api])

  if (!api) return <p className="dbg-empty muted">{tr('Gỡ lỗi không dùng được ở chế độ này.')}</p>
  const { status } = debug
  const isStopped = status === 'stopped' && debug.frameGeneration !== null
  const chosen = debug.config
  const list = configs ?? []
  const selected = chosen ? list.find((item) => configKey(item) === configKey(chosen)) : undefined
  const runKind = selected ? selected.kind : kind
  // Python attach nối thẳng vào adapter của tiến trình đích (debugpy.listen) nên không cần tải debugpy.
  const needsAdapter = runKind && installed && !installed[runKind] && !(runKind === 'python' && selected?.request === 'attach') ? runKind : null
  const nodeAttachBlocked = attachKind === 'node' && !!installed && !installed.node
  const installing = installStage === 'downloading' || installStage === 'verifying'
  const install = async (adapter: DebugKind) => {
    setInstallStage('downloading')
    setDebugError(null)
    setAdapterError(null)
    try {
      await api.installAdapter(adapter)
      setInstallStage('verifying')
      const nextStatus = await api.adapterStatus()
      setInstalled(nextStatus)
      if (!nextStatus?.[adapter]) {
        setInstallStage('error')
        setDebugError(msg('Đã tải gói {adapter} nhưng giải nén hoặc xác minh chưa hoàn tất.', { adapter: ADAPTER_LABEL[adapter] }))
        return
      }
      setInstallStage('ready')
    } catch (e) {
      setInstallStage('error')
      setDebugError(errorMsg(e))
    }
  }
  const banner = (adapter: DebugKind) => (
    <div className="dbg-install" style={{ flexShrink: 0, minHeight: 'fit-content' }}>
      <span>{tr('Cần tải {adapter} (mã nguồn mở, MIT) về thư mục dữ liệu của app.', { adapter: ADAPTER_LABEL[adapter] })}</span>
      <button type="button" className="primary" disabled={installing} onClick={() => void install(adapter)}>
        {installStage === 'downloading'
          ? tr('Đang tải…')
          : installStage === 'verifying'
            ? tr('Đang giải nén & xác minh…')
            : tr('Tải về')}
      </button>
    </div>
  )
  // Mở tệp cấu hình (tạo .vscode/launch.json mẫu nếu dự án chưa có) rồi đọc lại danh sách.
  const openConfigFile = async () => {
    try {
      onOpenFile(await api.configFile(projectId), 1)
      void loadConfigs()
    } catch (e) { setConfigError(errorMsg(e)) }
  }
  const snapshotSentNote = snapshotSent?.key === `${projectId}:${generationKey}` ? snapshotSent.note : null
  const attach = () => void attachDebugging(projectId, attachKind, attachHost.trim() || ATTACH_DEFAULT[attachKind].host, Number(attachPort.trim() || ATTACH_DEFAULT[attachKind].port))
  const breakpoints = Object.entries(debug.breakpoints).sort(([a], [b]) => a.localeCompare(b)).flatMap(([file, points]) => points.map((point) => ({ file, ...point })))
  const sections: PaneSection<DebugLayoutSection>[] = [
    { id: 'stack', title: 'Ngăn xếp gọi', children: <>
      <ul className="dbg-list">{debug.frames.map((f) => (
        <li key={f.id}><button type="button" className="dbg-frame" aria-current={f.id === debug.frameId || undefined} onClick={() => void selectFrame(f)}>
          <span>{f.name}</span><span className="muted">{f.file ? `${f.file.split('/').pop()}:${f.line}` : tr('ngoài dự án')}</span>
        </button></li>
      ))}</ul>
    </> },
    { id: 'watches', title: 'Theo dõi', children: <>
      <ul className="dbg-list">{debug.watches.map((item) => (
        <li key={item.expression} className="dbg-watch">
          <span className="dbg-watch-value" title={item.value ?? ''}><b>{item.expression}</b>: {item.value ?? '—'}</span>
          <button type="button" className="dbg-remove" aria-label={tr('Bỏ theo dõi {expression}', { expression: item.expression })} onClick={() => removeWatch(item.expression)}><Icon name="close" size={11} /></button>
        </li>
      ))}</ul>
      <form className="dbg-input" onSubmit={(event) => { event.preventDefault(); addWatch(watch); setWatch('') }}>
        <input aria-label={tr('Thêm biểu thức theo dõi')} placeholder={tr('Thêm biểu thức theo dõi')} value={watch} onChange={(event) => setWatch(event.target.value)} />
        <button type="submit" aria-label={tr('Thêm biểu thức theo dõi')} title={tr('Thêm biểu thức theo dõi')}>+</button>
      </form>
    </> },
    { id: 'variables', title: 'Biến', children: <>
      {debug.variableError && <p role="alert" className="dbg-error">{msgText(debug.variableError)}</p>}
      {debug.scopes.map((scope) => (
        <div key={scope.variablesReference || scope.name}>
          <p className="dbg-scope muted">
            {scope.name}
            {scope.expensive ? ` · ${tr('tốn tài nguyên — bỏ qua tự động')}` : ''}
            {scope.truncatedCount ? ` · ${tr('ẩn thêm {n} biến', { n: scope.truncatedCount })}` : ''}
          </p>
          <ul className="dbg-list">
            {scope.vars.map((v) => (
              <VariableRow
                key={`${generationKey}:${scope.name}:${v.name}`}
                variable={v}
                scopeName={scope.name}
                depth={0}
                generationKey={generationKey}
                frameGeneration={debug.frameGeneration}
                isStopped={isStopped}
                selectedNames={selectedNames}
                onToggleShare={toggleSharedVariable}
                onChildError={setDebugVariableError}
              />
            ))}
          </ul>
        </div>
      ))}
    </> },
    { id: 'modules', title: 'Mô-đun', children: <>
      {debug.moduleError && <p role="alert" className="dbg-error">{msgText(debug.moduleError)}</p>}
      {!debug.modules.length && !debug.moduleError && <p className="dbg-empty muted">{tr('Adapter không cung cấp danh sách module.')}</p>}
      <ul className="dbg-list">{debug.modules.map((module) => (
        <li key={module.id} className="dbg-scope" title={module.path ?? undefined}>{module.name}{module.version ? ` · ${module.version}` : ''}</li>
      ))}</ul>
    </> },
    { id: 'sources', title: 'Nguồn đã tải', children: <>
      {debug.sourceError && <p role="alert" className="dbg-error">{msgText(debug.sourceError)}</p>}
      {!debug.loadedSources.length && !debug.sourceError && <p className="dbg-empty muted">{tr('Adapter không cung cấp danh sách nguồn.')}</p>}
      <ul className="dbg-list">{debug.loadedSources.map((source, index) => (
        <li key={source.sourceReference ?? source.path ?? source.name ?? index} className="dbg-scope" title={source.path ?? undefined}>{source.path ?? source.name ?? tr('(nguồn không tên)')}</li>
      ))}</ul>
    </> },
    { id: 'breakpoints', title: 'Điểm dừng', actions: <button type="button" className="dbg-btn" disabled={!breakpoints.length} title={tr('Xoá tất cả điểm dừng')} aria-label={tr('Xoá tất cả điểm dừng')} onClick={clearAllBreakpoints}><Icon name="trash" size={13} /></button>, children: <>
      {breakpoints.length === 0 && <p className="dbg-empty muted">{tr('Bấm lề trái của editor để đặt điểm dừng.')}</p>}
      <ul className="dbg-list">{breakpoints.map((b) => (
        <li key={`${b.file}:${b.line}`}>
          <div className="dbg-bp">
            <input type="checkbox" checked={b.enabled} aria-label={tr('Bật điểm dừng {file}:{line}', { file: b.file, line: b.line })} onChange={(event) => setBreakpoint(b.file, b.line, { enabled: event.target.checked })} />
            <button type="button" className="dbg-frame" title={b.file} onClick={() => onOpenFile(b.file, b.line)}>
              <span className={`dbg-dot${b.logMessage ? ' dbg-dot-log' : ''}`} />{b.file.split('/').pop()}<span className="muted">:{b.line}</span>
            </button>
            <button type="button" className="dbg-remove" aria-label={tr('Sửa điểm dừng {file}:{line}', { file: b.file, line: b.line })} title={tr('Sửa điểm dừng')} onClick={() => setEditing({ file: b.file, line: b.line })}><Icon name="pencil" size={11} /></button>
            <button type="button" className="dbg-remove" aria-label={tr('Bỏ điểm dừng {file}:{line}', { file: b.file, line: b.line })} onClick={() => toggleBreakpoint(b.file, b.line)}><Icon name="close" size={11} /></button>
          </div>
          {(b.condition || b.hitCondition || b.logMessage) && <p className="dbg-bp-info muted">{[b.condition && tr('Điều kiện: {condition}', { condition: b.condition }), b.hitCondition && tr('Số lần: {count}', { count: b.hitCondition }), b.logMessage && tr('Log: {message}', { message: b.logMessage })].filter(Boolean).join(' · ')}</p>}
          {editing?.file === b.file && editing.line === b.line && <BreakpointForm point={b} onSave={(changes) => { setBreakpoint(b.file, b.line, changes); setEditing(null) }} onCancel={() => setEditing(null)} />}
        </li>
      ))}</ul>
    </> },
    { id: 'console', title: 'Bảng điều khiển gỡ lỗi', children: <>
      <pre ref={output} className="dbg-output" aria-live="polite" data-output-count={debug.output.length}>{debug.output.join('')}</pre>
      <form className="dbg-input" onSubmit={(event) => {
        event.preventDefault()
        if (!expression.trim()) return
        evaluateConsole(expression)
        setHistory([...history, expression])
        setHistoryIndex(history.length + 1)
        setExpression('')
        setDraft('')
      }}>
        <input ref={consoleInputRef} aria-label={tr('Tính biểu thức')} placeholder={tr('Tính biểu thức')} disabled={status !== 'stopped' || debug.frameId === null} value={expression}
          onChange={(event) => setExpression(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === 'ArrowUp' && history.length) {
              event.preventDefault()
              if (historyIndex === history.length) setDraft(expression)
              const index = Math.max(0, historyIndex - 1)
              setHistoryIndex(index); setExpression(history[index])
            } else if (event.key === 'ArrowDown' && historyIndex < history.length) {
              event.preventDefault()
              const index = historyIndex + 1
              setHistoryIndex(index); setExpression(index === history.length ? draft : history[index])
            }
          }} />
        <button type="submit" disabled={status !== 'stopped' || debug.frameId === null} aria-label={tr('Tính biểu thức')}>↵</button>
      </form>
    </> }
  ]

  const tip = (label: string, id: string) => {
    const key = shortcutHint(id)
    return key ? `${label} (${key})` : label
  }

  return (
    <div className="debug-panel">
      <div className="dbg-toolbar" role="toolbar" aria-label={tr('Điều khiển gỡ lỗi')} style={{ flexShrink: 0, minHeight: 'fit-content', flexWrap: 'wrap' }}>
        {status === 'idle' || status === 'starting'
          ? <button type="button" className="dbg-btn dbg-run" disabled={(!chosen && (!kind || !target)) || status === 'starting' || !!needsAdapter} title={tip(tr('Bắt đầu gỡ lỗi'), 'debug.start')} aria-label={tr('Bắt đầu gỡ lỗi')} onClick={() => void startDebugging(projectId, kind, target ?? null)}>▶</button>
          : status === 'running'
            ? <button type="button" className="dbg-btn" title={tip(tr('Tạm dừng'), 'debug.pause')} aria-label={tr('Tạm dừng')} onClick={pauseDebugging}>Ⅱ</button>
            : <button type="button" className="dbg-btn" title={tip(tr('Chạy tiếp'), 'debug.start')} aria-label={tr('Chạy tiếp')} onClick={() => debugStep('continue')}>▶</button>}
        <button type="button" className="dbg-btn" disabled={status !== 'stopped'} title={tip(tr('Bước qua'), 'debug.step_over')} aria-label={tr('Bước qua')} onClick={() => debugStep('next')}>↷</button>
        <button type="button" className="dbg-btn" disabled={status !== 'stopped'} title={tip(tr('Bước vào'), 'debug.step_into')} aria-label={tr('Bước vào')} onClick={() => debugStep('stepIn')}>↓</button>
        <button type="button" className="dbg-btn" disabled={status !== 'stopped'} title={tip(tr('Bước ra'), 'debug.step_out')} aria-label={tr('Bước ra')} onClick={() => debugStep('stepOut')}>↑</button>
        <button type="button" className="dbg-btn" disabled={status !== 'running' && status !== 'stopped'} title={tip(tr('Chạy lại'), 'debug.restart')} aria-label={tr('Chạy lại phiên')} onClick={restartDebugging}>↻</button>
        <button type="button" className="dbg-btn dbg-stop" disabled={status === 'idle'} title={tip(tr('Dừng'), 'debug.stop')} aria-label={tr('Dừng gỡ lỗi')} onClick={stopDebugging}>■</button>
        <span className="dbg-status muted" role="status">{status === 'idle' ? '' : status === 'starting' ? tr('Đang khởi động…') : status === 'running' ? tr('Đang chạy') : tr('Đang dừng')}</span>
      </div>
      <p className="dbg-target" style={{ flexShrink: 0, whiteSpace: 'normal', overflowWrap: 'anywhere' }}>{selected
        ? <><b>{selected.name}</b> <span className="muted">· {selected.request} · {ADAPTER_LABEL[selected.kind]}</span></>
        : target ? <><b>{target}</b> <span className="muted">· {kind ? ADAPTER_LABEL[kind] : tr('chỉ gỡ lỗi được tệp .js, .mjs, .cjs, .py')}</span></> : <span className="muted">{tr('Mở một tệp .js hoặc .py rồi bấm chạy.')}</span>}</p>
      {needsAdapter && banner(needsAdapter)}
      {adapterError && <p role="alert" className="dbg-error">{msgText(adapterError)}</p>}
      {debug.error && <p role="alert" className="dbg-error">{msgText(debug.error)}</p>}
      <section aria-label={tr('Cấu hình gỡ lỗi')} style={{ flexShrink: 0, minHeight: 'fit-content' }}><div className="dbg-section-head" style={{ flexWrap: 'wrap', gap: 4 }}><h3>{tr('Cấu hình')}</h3>
        <div className="dbg-actions">
          <button type="button" className="dbg-btn" title={tr('Tải lại danh sách cấu hình')} aria-label={tr('Tải lại cấu hình')} onClick={() => void loadConfigs()}><Icon name="refresh" size={13} /></button>
          <button type="button" className="dbg-btn" title={tr('Mở tệp cấu hình (.vscode/launch.json; tạo mẫu nếu chưa có)')} aria-label={tr('Mở tệp cấu hình gỡ lỗi')} onClick={() => void openConfigFile()}><Icon name="pencil" size={13} /></button>
        </div></div>
        <select className="dbg-select" aria-label={tr('Cấu hình khởi chạy')} disabled={status !== 'idle'} value={selected ? configKey(selected) : ''}
          onChange={(event) => {
            const next = list.find((item) => configKey(item) === event.target.value)
            selectDebugConfig(next ? { source: next.source, name: next.name } : null)
          }}>
          <option value="">{tr('Chạy tệp đang mở')}</option>
          {list.map((item) => <option key={configKey(item)} value={configKey(item)} title={item.source}>{item.name} · {item.request}</option>)}
        </select>
        {configError && <p role="alert" className="dbg-error">{msgText(configError)}</p>}
      </section>
      {status === 'idle' && (
        <section aria-label={tr('Gắn vào tiến trình')} style={{ flexShrink: 0, minHeight: 'fit-content' }}><h3>{tr('Gắn vào tiến trình')}</h3>
          <form className="dbg-input dbg-attach" onSubmit={(event) => { event.preventDefault(); attach() }}>
            <select aria-label={tr('Loại tiến trình')} value={attachKind} onChange={(event) => setAttachKind(event.target.value as DebugKind)}>
              <option value="node">Node.js</option><option value="python">Python</option>
            </select>
            <input className="dbg-host" aria-label={tr('Địa chỉ')} placeholder={ATTACH_DEFAULT[attachKind].host} value={attachHost} onChange={(event) => setAttachHost(event.target.value)} />
            <input aria-label={tr('Cổng')} className="dbg-port" inputMode="numeric" placeholder={String(ATTACH_DEFAULT[attachKind].port)} value={attachPort} onChange={(event) => setAttachPort(event.target.value)} />
            <button type="submit" disabled={nodeAttachBlocked}>{tr('Gắn vào')}</button>
          </form>
          <p className="dbg-empty muted">{attachKind === 'node' ? tr('Chạy tiến trình bằng node --inspect (cổng mặc định 9229).') : tr('Mã Python cần gọi debugpy.listen(5678) (cổng mặc định 5678).')}</p>
          {nodeAttachBlocked && needsAdapter !== 'node' && banner('node')}
        </section>
      )}
      <div style={{ flexShrink: 0, minHeight: 'fit-content' }}>
        <PaneStack sections={sections} state={layout} onToggle={layout.toggle} onResize={layout.setHeight} />
      </div>
      <section
        aria-label={tr('Snapshot gỡ lỗi cho Nex')}
        style={{
          flexShrink: 0,
          minHeight: 'fit-content',
          borderTop: '1px solid var(--color-border)',
          padding: '8px',
          display: 'flex',
          flexDirection: 'column',
          gap: 6
        }}
      >
        <div className="dbg-section-head" style={{ paddingRight: 0, flexWrap: 'wrap', gap: 4 }}>
          <h3 style={{ margin: 0, padding: 0 }}>@debug.snapshot</h3>
          {isStopped && debug.frameGeneration && (
            <span className="muted" style={{ fontSize: 11, overflowWrap: 'anywhere' }}>
              gen #{debug.frameGeneration.generation} · {debug.frameGeneration.frame_name}
            </span>
          )}
        </div>
        {isStopped && !snapshotPreview.invalidated ? (
          snapshotPreview.variables.length > 0 ? (
            <ul className="dbg-list" aria-label={tr('Xem trước biến chia sẻ')} style={{ border: '1px solid var(--color-border)', borderRadius: 6, padding: '4px 6px', background: 'var(--color-surface)' }}>
              {snapshotPreview.variables.map((v) => (
                <li key={v.name} style={{ fontSize: 11, fontFamily: 'var(--font-mono, monospace)', overflowWrap: 'anywhere', padding: '2px 0' }}>
                  <b>{v.name}</b>
                  <span className="muted"> [{v.scope_kind}{v.type ? `, ${v.type}` : ''}{v.redacted ? `, ${tr('Đã che')}` : ''}{v.truncated ? `, ${tr('Cắt')}` : ''}]</span>
                  : {v.value_preview}
                </li>
              ))}
            </ul>
          ) : (
            <p className="dbg-empty muted" style={{ padding: 0 }}>
              {tr('Chọn biến ở mục Biến để xem trước và gửi @debug.snapshot cho Nex (0 lần gọi evaluate).')}
            </p>
          )
        ) : (
          <p className="dbg-empty muted" style={{ padding: 0 }}>
            {tr('Chỉ gửi @debug.snapshot khi đang dừng tại một frame.')}
          </p>
        )}
        {debug.snapshotError && <p role="alert" className="dbg-error" style={{ margin: 0 }}>{msgText(debug.snapshotError)}</p>}
        {snapshotSentNote && <p role="status" className="dbg-empty" style={{ padding: 0, color: 'var(--green, #3fb950)' }}>{msgText(snapshotSentNote)}</p>}
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
          <button
            type="button"
            className="primary"
            disabled={!isStopped || snapshotPreview.invalidated || snapshotPreview.variables.length === 0}
            onClick={() => void handleSendSnapshot()}
            style={{ maxWidth: '100%', whiteSpace: 'normal', textAlign: 'left', padding: '4px 10px', fontSize: 12, borderRadius: 6 }}
          >
            {tr('Gửi snapshot cho Nex (@debug.snapshot)')}
          </button>
        </div>
      </section>
      <section aria-label={tr('Điều tra Traceback')} style={{ flexShrink: 0, minHeight: 'fit-content', borderTop: '1px solid var(--color-border)', padding: '6px 8px' }}>
        <div className="dbg-section-head" style={{ paddingRight: 0, flexShrink: 0, minHeight: 'fit-content' }}>
          <button
            type="button"
            className="pane-toggle"
            style={{ minHeight: 'fit-content' }}
            aria-expanded={tracebackOpen}
            onClick={() => setTracebackOpen((v) => !v)}
          >
            <span className={tracebackOpen ? 'pane-collapse-open' : undefined}><Icon name="chevron" size={13} /></span>
            <h3>{tr('Điều tra Traceback')}</h3>
          </button>
        </div>
        {tracebackOpen && (
          <div style={{ marginTop: 6, maxHeight: 320, overflowY: 'auto', overflowX: 'auto' }}>
            <TracebackInvestigationPanel
              projectId={projectId}
              liveFrames={debug.frames}
              api={tracebackApi}
              onOpenFile={onOpenFile}
              onOpenFlow={onOpenFlow}
            />
          </div>
        )}
      </section>
      <section aria-label={tr('So sánh vết chạy và Adapter')} style={{ flexShrink: 0, minHeight: 'fit-content', borderTop: '1px solid var(--color-border)', padding: '6px 8px' }}>
        <div className="dbg-section-head" style={{ paddingRight: 0, flexShrink: 0, minHeight: 'fit-content' }}>
          <button
            type="button"
            className="pane-toggle"
            style={{ minHeight: 'fit-content' }}
            aria-expanded={diffOpen}
            onClick={() => {
              const next = !diffOpen
              setDiffOpen(next)
              if (next && runtimeDiff === null && !diffLoading) void loadRuntimeDiff()
            }}
          >
            <span className={diffOpen ? 'pane-collapse-open' : undefined}><Icon name="chevron" size={13} /></span>
            <h3>{tr('So sánh vết chạy & Adapter')}</h3>
          </button>
        </div>
        {diffOpen && (
          <div style={{ marginTop: 6, maxHeight: 320, overflowY: 'auto', overflowX: 'hidden', minWidth: 0 }}>
            <RuntimeStaticDiffSection
              diff={runtimeDiff}
              loading={diffLoading}
              error={diffError}
              onRefresh={() => void loadRuntimeDiff()}
              onOpenFile={onOpenFile}
            />
          </div>
        )}
      </section>
    </div>
  )
}
