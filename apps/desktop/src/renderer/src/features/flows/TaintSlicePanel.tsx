import type {
  TaintCfgNode,
  TaintGap,
  TaintPath,
  TaintSimulationResult,
  TaintSliceDirection,
  TaintSliceResult,
  TaintTraceResult,
  TaintTraceStep,
  TaintVerdict,
  TaintWhatIfSanitizerRule
} from '@nexgraph/contracts/m3-analysis'
import { type CSSProperties, useCallback, useEffect, useId, useMemo, useRef, useState } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { type Message, msg, msgText } from '../../shared/lib/messages'

export const WHAT_IF_DISCLAIMER_TEXT = 'Giả định mô phỏng tạm — không sửa dữ liệu gốc'

export interface TaintCandidateOption {
  id?: string
  label: string
  file?: string | null
  line?: number | null
}

export interface TaintTraceInvokePayload {
  sources: string[]
  sinks: string[]
  sanitizers?: string[]
  scope?: 'project' | 'file' | 'function'
  files?: string[]
  entry?: string
}

export interface TaintSliceInvokePayload {
  file: string
  line: number
  col?: number | null
  direction: TaintSliceDirection
  anchor_binding?: string | null
}

export interface TaintSimulateInvokePayload {
  sources: string[]
  sinks: string[]
  sanitizers?: string[]
  rules: TaintWhatIfSanitizerRule[]
  scope?: 'project' | 'file' | 'function'
  files?: string[]
  entry?: string
}

type TaintGraphBridge = {
  taintTrace?: (projectId: string, opts: TaintTraceInvokePayload) => Promise<TaintTraceResult>
  taintSlice?: (projectId: string, opts: TaintSliceInvokePayload) => Promise<TaintSliceResult>
  taintSimulate?: (projectId: string, opts: TaintSimulateInvokePayload) => Promise<TaintSimulationResult>
}

function resolveTaintBridge(): TaintGraphBridge | undefined {
  return typeof window !== 'undefined' ? (window.nexgraph?.graph as TaintGraphBridge | undefined) : undefined
}

export interface TaintSlicePanelProps {
  projectId: string
  initialSource?: string
  initialSink?: string
  initialAnchor?: {
    file: string
    line: number
    col?: number | null
    bindingName?: string | null
  }
  candidates?: readonly TaintCandidateOption[]
  initialTraceResult?: TaintTraceResult | null
  initialSliceResult?: TaintSliceResult | null
  onOpenCode?: (file: string, line: number, column?: number) => void
  onSliceChange?: (slice: TaintSliceResult | null, enabled: boolean) => void
  onPathsChange?: (paths: TaintPath[], simulated: boolean) => void
  onTrace?: (payload: TaintTraceInvokePayload) => Promise<TaintTraceResult>
  onSlice?: (payload: TaintSliceInvokePayload) => Promise<TaintSliceResult>
  onSimulate?: (payload: TaintSimulateInvokePayload) => Promise<TaintSimulationResult>
}

const cardStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 8,
  padding: 10,
  border: '1px solid var(--color-border)',
  borderRadius: 8,
  background: 'var(--color-surface)',
  minWidth: 0
}

const rowWrapStyle: CSSProperties = {
  display: 'flex',
  flexWrap: 'wrap',
  alignItems: 'center',
  gap: 6,
  minWidth: 0
}

const fieldStyle: CSSProperties = {
  display: 'flex',
  flexDirection: 'column',
  gap: 3,
  flex: '1 1 160px',
  minWidth: 0
}

const inputStyle: CSSProperties = {
  width: '100%',
  minWidth: 0,
  boxSizing: 'border-box',
  padding: '5px 8px',
  border: '1px solid var(--color-border)',
  borderRadius: 6,
  background: 'var(--color-surface)',
  color: 'var(--color-text)',
  font: 'inherit',
  fontSize: 12
}

const badgeStyle: CSSProperties = {
  display: 'inline-flex',
  alignItems: 'center',
  gap: 4,
  padding: '2px 7px',
  borderRadius: 999,
  border: '1px solid var(--color-border)',
  background: 'var(--panel, var(--track))',
  fontSize: 11,
  overflowWrap: 'anywhere'
}

const verdictStyle = (verdict: TaintVerdict): CSSProperties => {
  if (verdict === 'FOUND') {
    return {
      ...badgeStyle,
      background: 'var(--error-soft, rgba(220, 38, 38, 0.14))',
      borderColor: 'var(--color-error-red, #dc2626)',
      color: 'var(--color-error-red, #dc2626)',
      fontWeight: 700
    }
  }
  if (verdict === 'NO_FLOW') {
    return {
      ...badgeStyle,
      background: 'var(--success-soft, rgba(22, 163, 74, 0.14))',
      borderColor: 'var(--green, #16a34a)',
      color: 'var(--green, #16a34a)',
      fontWeight: 700
    }
  }
  return {
    ...badgeStyle,
    background: 'var(--amber-soft, rgba(217, 119, 6, 0.14))',
    borderColor: 'var(--amber, #d97706)',
    color: 'var(--amber, #d97706)',
    fontWeight: 700
  }
}

function verdictLabel(verdict: TaintVerdict): string {
  if (verdict === 'FOUND') return tr('FOUND · Có đường truyền dữ liệu')
  if (verdict === 'NO_FLOW') return tr('NO_FLOW · Không thấy đường trong phạm vi')
  return tr('UNKNOWN · Chưa xác định')
}

function directionLabel(dir: TaintSliceDirection): string {
  if (dir === 'backward') return tr('Lần ngược')
  if (dir === 'forward') return tr('Lần xuôi')
  return tr('Hai chiều')
}

function stepKindLabel(kind: TaintTraceStep['kind']): string {
  switch (kind) {
    case 'source':
      return tr('Nguồn')
    case 'definition':
      return tr('Định nghĩa')
    case 'read':
      return tr('Đọc')
    case 'assign':
      return tr('Gán')
    case 'call':
      return tr('Gọi')
    case 'param_pass':
      return tr('Tham số')
    case 'return':
      return tr('Trả về')
    case 'property_access':
      return tr('Thuộc tính')
    case 'sanitizer':
      return tr('Làm sạch')
    case 'sink':
      return tr('Đích')
    case 'unknown_boundary':
      return tr('Ranh giới chưa rõ')
  }
}

function gapKindLabel(kind: TaintGap['kind']): string {
  switch (kind) {
    case 'out_of_model_call':
      return tr('Lời gọi ngoài mô hình')
    case 'dynamic_dispatch':
      return tr('Điều phối động')
    case 'budget_exhausted':
      return tr('Chạm giới hạn ngân sách')
    case 'missing_cfg':
      return tr('Thiếu CFG')
    case 'alias_limit':
      return tr('Giới hạn alias')
    default:
      return kind
  }
}

function splitCsvIdentifiers(raw: string): string[] {
  return raw
    .split(',')
    .map((item) => item.trim())
    .filter(Boolean)
}

export function TaintSlicePanel({
  projectId,
  initialSource = '',
  initialSink = '',
  initialAnchor,
  candidates = [],
  initialTraceResult = null,
  initialSliceResult = null,
  onOpenCode,
  onSliceChange,
  onPathsChange,
  onTrace,
  onSlice,
  onSimulate
}: TaintSlicePanelProps) {
  const sourceListId = useId()
  const sinkListId = useId()

  const [sourceInput, setSourceInput] = useState(initialSource)
  const [sinkInput, setSinkInput] = useState(initialSink)
  const [sliceFile, setSliceFile] = useState(initialAnchor?.file ?? initialSliceResult?.anchor.file ?? '')
  const [sliceLine, setSliceLine] = useState(
    String(initialAnchor?.line ?? initialSliceResult?.anchor.line ?? 1)
  )
  const [sliceBinding, setSliceBinding] = useState(
    initialAnchor?.bindingName ?? initialSliceResult?.anchor.binding_name ?? ''
  )
  const [direction, setDirection] = useState<TaintSliceDirection>(
    initialSliceResult?.direction ?? 'both'
  )
  const [sliceDecorationEnabled, setSliceDecorationEnabled] = useState(Boolean(initialSliceResult))

  const [baselineTrace, setBaselineTrace] = useState<TaintTraceResult | null>(initialTraceResult)
  const [sliceResult, setSliceResult] = useState<TaintSliceResult | null>(initialSliceResult)

  const [whatIfEnabled, setWhatIfEnabled] = useState(false)
  const [whatIfRules, setWhatIfRules] = useState<TaintWhatIfSanitizerRule[]>([])
  const [newRuleFn, setNewRuleFn] = useState('')
  const [newRuleSig, setNewRuleSig] = useState('')
  const [newRuleClears, setNewRuleClears] = useState('')
  const [simulationResult, setSimulationResult] = useState<TaintSimulationResult | null>(null)

  const [traceLoading, setTraceLoading] = useState(false)
  const [sliceLoading, setSliceLoading] = useState(false)
  const [simulateLoading, setSimulateLoading] = useState(false)

  const [traceError, setTraceError] = useState<Message | null>(null)
  const [sliceError, setSliceError] = useState<Message | null>(null)
  const [simulateError, setSimulateError] = useState<Message | null>(null)

  const traceSeq = useRef(0)
  const sliceSeq = useRef(0)
  const simSeq = useRef(0)
  const ruleSeq = useRef(0)
  const prevProjectId = useRef(projectId)

  useEffect(() => {
    if (prevProjectId.current === projectId) return
    prevProjectId.current = projectId
    traceSeq.current += 1
    sliceSeq.current += 1
    simSeq.current += 1
    setBaselineTrace(null)
    setSliceResult(null)
    setSimulationResult(null)
    setWhatIfEnabled(false)
    setTraceError(null)
    setSliceError(null)
    setSimulateError(null)
    onSliceChange?.(null, false)
  }, [projectId, onSliceChange])

  useEffect(() => {
    onSliceChange?.(sliceResult, sliceDecorationEnabled && sliceResult !== null)
  }, [sliceResult, sliceDecorationEnabled, onSliceChange])

  const activePaths = useMemo<TaintPath[]>(() => {
    if (whatIfEnabled && simulationResult) {
      return simulationResult.remaining_paths
    }
    return baselineTrace?.paths ?? []
  }, [whatIfEnabled, simulationResult, baselineTrace])

  const activeVerdict = useMemo<TaintVerdict | null>(() => {
    if (whatIfEnabled && simulationResult) {
      return simulationResult.simulated_verdict
    }
    return baselineTrace?.verdict ?? null
  }, [whatIfEnabled, simulationResult, baselineTrace])

  const activeGaps = useMemo<TaintGap[]>(() => {
    if (whatIfEnabled && simulationResult) {
      return simulationResult.gaps
    }
    return baselineTrace?.gaps ?? []
  }, [whatIfEnabled, simulationResult, baselineTrace])

  useEffect(() => {
    onPathsChange?.(activePaths, Boolean(whatIfEnabled && simulationResult))
  }, [activePaths, whatIfEnabled, simulationResult, onPathsChange])

  const handleRunTrace = async () => {
    const sources = splitCsvIdentifiers(sourceInput)
    const sinks = splitCsvIdentifiers(sinkInput)
    if (sources.length === 0 || sinks.length === 0) {
      setTraceError(msg('Vui lòng nhập đầy đủ nguồn (source) và đích (sink).'))
      return
    }
    const bridgeTrace = resolveTaintBridge()?.taintTrace
    const runner = onTrace ?? (bridgeTrace ? (payload: TaintTraceInvokePayload) => bridgeTrace(projectId, payload) : null)
    if (!runner) {
      setTraceError(msg('Kênh truy vết dữ liệu taint chưa được kết nối trong ứng dụng.'))
      return
    }

    const req = ++traceSeq.current
    setTraceLoading(true)
    setTraceError(null)
    try {
      const result = await runner({ sources, sinks })
      if (req !== traceSeq.current) return
      setBaselineTrace(result)
      setSimulationResult(null)
    } catch (err) {
      if (req !== traceSeq.current) return
      setTraceError(errorMsg(err))
    } finally {
      if (req === traceSeq.current) setTraceLoading(false)
    }
  }

  const handleRunSlice = async (nextDirection: TaintSliceDirection = direction) => {
    const file = sliceFile.trim()
    const parsedLine = Number(sliceLine)
    if (!file) {
      setSliceError(msg('Vui lòng chọn tệp nguồn để cắt lát mã.'))
      return
    }
    if (!Number.isSafeInteger(parsedLine) || parsedLine < 1) {
      setSliceError(msg('Số dòng neo cắt lát phải là số nguyên dương.'))
      return
    }
    const bridgeSlice = resolveTaintBridge()?.taintSlice
    const runner = onSlice ?? (bridgeSlice ? (payload: TaintSliceInvokePayload) => bridgeSlice(projectId, payload) : null)
    if (!runner) {
      setSliceError(msg('Kênh cắt lát mã taint chưa được kết nối trong ứng dụng.'))
      return
    }

    const req = ++sliceSeq.current
    setSliceLoading(true)
    setSliceError(null)
    try {
      const result = await runner({
        file,
        line: parsedLine,
        direction: nextDirection,
        ...(sliceBinding.trim() ? { anchor_binding: sliceBinding.trim() } : {})
      })
      if (req !== sliceSeq.current) return
      setSliceResult(result)
      setSliceDecorationEnabled(true)
    } catch (err) {
      if (req !== sliceSeq.current) return
      setSliceError(errorMsg(err))
    } finally {
      if (req === sliceSeq.current) setSliceLoading(false)
    }
  }

  const runSimulationWithRules = useCallback(async (rulesToRun: TaintWhatIfSanitizerRule[]) => {
    const sources = splitCsvIdentifiers(sourceInput)
    const sinks = splitCsvIdentifiers(sinkInput)
    if (sources.length === 0 || sinks.length === 0) {
      setSimulateError(msg('Cần có nguồn (source) và đích (sink) để mô phỏng What-if.'))
      return
    }
    const bridgeSimulate = resolveTaintBridge()?.taintSimulate
    const runner = onSimulate ?? (bridgeSimulate ? (payload: TaintSimulateInvokePayload) => bridgeSimulate(projectId, payload) : null)
    if (!runner) {
      setSimulateError(msg('Kênh mô phỏng What-if sanitizer chưa được kết nối trong ứng dụng.'))
      return
    }

    const req = ++simSeq.current
    setSimulateLoading(true)
    setSimulateError(null)
    try {
      const result = await runner({
        sources,
        sinks,
        rules: rulesToRun
      })
      if (req !== simSeq.current) return
      setSimulationResult(result)
    } catch (err) {
      if (req !== simSeq.current) return
      setSimulateError(errorMsg(err))
    } finally {
      if (req === simSeq.current) setSimulateLoading(false)
    }
  }, [onSimulate, projectId, sinkInput, sourceInput])

  const handleToggleWhatIf = () => {
    const next = !whatIfEnabled
    setWhatIfEnabled(next)
    setSimulateError(null)
    if (!next) {
      // Tắt mô phỏng: huỷ các lượt mô phỏng đang bay và trả nguyên baseline gốc.
      simSeq.current += 1
      return
    }
    if (whatIfRules.some((r) => r.enabled) && splitCsvIdentifiers(sourceInput).length > 0 && splitCsvIdentifiers(sinkInput).length > 0) {
      void runSimulationWithRules(whatIfRules)
    }
  }

  const handleAddRule = () => {
    const fn = newRuleFn.trim()
    if (!fn) {
      setSimulateError(msg('Vui lòng nhập tên hàm sanitizer giả định.'))
      return
    }
    const clears = splitCsvIdentifiers(newRuleClears)
    const nextRule: TaintWhatIfSanitizerRule = {
      id: `whatif-${++ruleSeq.current}-${fn}`,
      function_name: fn,
      ...(newRuleSig.trim() ? { signature: newRuleSig.trim() } : {}),
      ...(clears.length > 0 ? { clears_property_paths: clears } : {}),
      enabled: true
    }
    const nextRules = [...whatIfRules, nextRule]
    setWhatIfRules(nextRules)
    setNewRuleFn('')
    setNewRuleSig('')
    setNewRuleClears('')
    setSimulateError(null)
    if (whatIfEnabled && splitCsvIdentifiers(sourceInput).length > 0 && splitCsvIdentifiers(sinkInput).length > 0) {
      void runSimulationWithRules(nextRules)
    }
  }

  const handleToggleRule = (ruleId: string) => {
    const nextRules = whatIfRules.map((rule) => (
      rule.id === ruleId ? { ...rule, enabled: !rule.enabled } : rule
    ))
    setWhatIfRules(nextRules)
    if (whatIfEnabled && splitCsvIdentifiers(sourceInput).length > 0 && splitCsvIdentifiers(sinkInput).length > 0) {
      void runSimulationWithRules(nextRules)
    }
  }

  const handleRemoveRule = (ruleId: string) => {
    const nextRules = whatIfRules.filter((rule) => rule.id !== ruleId)
    setWhatIfRules(nextRules)
    if (whatIfEnabled && nextRules.some((r) => r.enabled)) {
      void runSimulationWithRules(nextRules)
    } else if (nextRules.length === 0) {
      setSimulationResult(null)
    }
  }

  const handleDirectionChange = (nextDir: TaintSliceDirection) => {
    setDirection(nextDir)
    if (sliceFile.trim() && Number.isSafeInteger(Number(sliceLine)) && Number(sliceLine) >= 1) {
      const hasSliceChannel = Boolean(onSlice || resolveTaintBridge()?.taintSlice)
      if (hasSliceChannel && sliceResult) {
        void handleRunSlice(nextDir)
      }
    }
  }

  const handleUseStepForSlice = (step: TaintTraceStep) => {
    if (step.file) setSliceFile(step.file)
    if (step.line >= 1) setSliceLine(String(step.line))
    if (step.binding_name) setSliceBinding(step.binding_name)
    if (onOpenCode && step.file) onOpenCode(step.file, step.line, step.col ?? undefined)
  }

  return (
    <section className="taint-slice-panel" aria-label={tr('Lần dữ liệu và cắt lát mã')} style={cardStyle}>
      <header style={{ ...rowWrapStyle, justifyContent: 'space-between' }}>
        <div>
          <strong style={{ fontSize: 13 }}>{tr('Lần dữ liệu & Cắt lát mã (Taint)')}</strong>
          <div className="muted small">
            {tr('Truy vết nguồn → đích, cắt lát theo phạm vi và thử giả thuyết làm sạch tạm.')}
          </div>
        </div>
        {activeVerdict && (
          <span
            className="taint-verdict-badge"
            data-verdict={activeVerdict}
            data-simulated={String(Boolean(whatIfEnabled && simulationResult))}
            style={verdictStyle(activeVerdict)}
          >
            {verdictLabel(activeVerdict)}
          </span>
        )}
      </header>

      {/* Chọn nguồn (source) & đích (sink) */}
      <div style={rowWrapStyle}>
        <label style={fieldStyle}>
          <span className="small">{tr('Nguồn (source)')}</span>
          <input
            type="text"
            list={candidates.length > 0 ? sourceListId : undefined}
            aria-label={tr('Nguồn (source)')}
            placeholder={tr('Ví dụ: input, req.body, src/api.ts::readInput')}
            style={inputStyle}
            value={sourceInput}
            onChange={(e) => setSourceInput(e.target.value)}
          />
          {candidates.length > 0 && (
            <datalist id={sourceListId}>
              {candidates.map((cand) => (
                <option key={`src-${cand.id ?? cand.label}`} value={cand.id ?? cand.label}>
                  {cand.label}
                </option>
              ))}
            </datalist>
          )}
        </label>

        <label style={fieldStyle}>
          <span className="small">{tr('Đích (sink)')}</span>
          <input
            type="text"
            list={candidates.length > 0 ? sinkListId : undefined}
            aria-label={tr('Đích (sink)')}
            placeholder={tr('Ví dụ: display, db.query, res.send')}
            style={inputStyle}
            value={sinkInput}
            onChange={(e) => setSinkInput(e.target.value)}
          />
          {candidates.length > 0 && (
            <datalist id={sinkListId}>
              {candidates.map((cand) => (
                <option key={`sink-${cand.id ?? cand.label}`} value={cand.id ?? cand.label}>
                  {cand.label}
                </option>
              ))}
            </datalist>
          )}
        </label>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignSelf: 'flex-end' }}>
          <button
            type="button"
            className="btn-action"
            disabled={traceLoading}
            onClick={() => { void handleRunTrace() }}
          >
            {traceLoading ? tr('Đang truy vết…') : tr('Truy vết dòng dữ liệu')}
          </button>
        </div>
      </div>

      {candidates.length > 0 && (
        <div style={rowWrapStyle}>
          <label className="small" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <span>{tr('Chọn nhanh nguồn')}</span>
            <select
              aria-label={tr('Chọn nhanh nguồn')}
              style={{ ...inputStyle, width: 'auto' }}
              value=""
              onChange={(e) => {
                if (e.target.value) setSourceInput(e.target.value)
              }}
            >
              <option value="">{tr('— Chọn ứng viên —')}</option>
              {candidates.map((cand) => (
                <option key={`pick-src-${cand.id ?? cand.label}`} value={cand.id ?? cand.label}>
                  {cand.label}{cand.file ? ` (${cand.file}${cand.line ? `:${cand.line}` : ''})` : ''}
                </option>
              ))}
            </select>
          </label>
          <label className="small" style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
            <span>{tr('Chọn nhanh đích')}</span>
            <select
              aria-label={tr('Chọn nhanh đích')}
              style={{ ...inputStyle, width: 'auto' }}
              value=""
              onChange={(e) => {
                if (e.target.value) setSinkInput(e.target.value)
              }}
            >
              <option value="">{tr('— Chọn ứng viên —')}</option>
              {candidates.map((cand) => (
                <option key={`pick-sink-${cand.id ?? cand.label}`} value={cand.id ?? cand.label}>
                  {cand.label}{cand.file ? ` (${cand.file}${cand.line ? `:${cand.line}` : ''})` : ''}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}

      {traceError && (
        <div role="alert" className="error small" style={{ overflowWrap: 'anywhere' }}>
          {msgText(traceError)}
        </div>
      )}

      {/* Thanh điều khiển hướng cắt lát (F02) */}
      <div
        style={{
          ...cardStyle,
          background: 'var(--panel, var(--color-surface))',
          padding: 8
        }}
      >
        <div style={{ ...rowWrapStyle, justifyContent: 'space-between' }}>
          <strong className="small">{tr('Cắt lát mã (Slice)')}</strong>
          <div role="group" aria-label={tr('Hướng cắt lát')} style={rowWrapStyle}>
            {(['backward', 'forward', 'both'] as const).map((dir) => (
              <button
                key={dir}
                type="button"
                className={`btn-action${direction === dir ? ' current' : ''}`}
                aria-pressed={direction === dir}
                onClick={() => handleDirectionChange(dir)}
              >
                {directionLabel(dir)}
              </button>
            ))}
          </div>
        </div>

        <div style={rowWrapStyle}>
          <label style={fieldStyle}>
            <span className="small">{tr('Tệp neo')}</span>
            <input
              type="text"
              aria-label={tr('Tệp neo cắt lát')}
              placeholder="src/handler.ts"
              style={inputStyle}
              value={sliceFile}
              onChange={(e) => setSliceFile(e.target.value)}
            />
          </label>
          <label style={{ ...fieldStyle, flex: '0 1 92px' }}>
            <span className="small">{tr('Dòng')}</span>
            <input
              type="number"
              min={1}
              aria-label={tr('Dòng neo cắt lát')}
              style={inputStyle}
              value={sliceLine}
              onChange={(e) => setSliceLine(e.target.value)}
            />
          </label>
          <label style={{ ...fieldStyle, flex: '0 1 130px' }}>
            <span className="small">{tr('Biến neo')}</span>
            <input
              type="text"
              aria-label={tr('Biến neo cắt lát')}
              placeholder="y"
              style={inputStyle}
              value={sliceBinding}
              onChange={(e) => setSliceBinding(e.target.value)}
            />
          </label>
          <div style={{ ...rowWrapStyle, alignSelf: 'flex-end' }}>
            <button
              type="button"
              className="btn-action"
              disabled={sliceLoading}
              onClick={() => { void handleRunSlice() }}
            >
              {sliceLoading ? tr('Đang cắt lát…') : tr('Cắt lát mã')}
            </button>
            {sliceResult && (
              <button
                type="button"
                className={`btn-action${sliceDecorationEnabled ? ' current' : ''}`}
                aria-pressed={sliceDecorationEnabled}
                onClick={() => setSliceDecorationEnabled((prev) => !prev)}
              >
                {sliceDecorationEnabled ? tr('Đang tô lát cắt') : tr('Tắt tô lát cắt')}
              </button>
            )}
          </div>
        </div>

        {sliceError && (
          <div role="alert" className="error small" style={{ overflowWrap: 'anywhere' }}>
            {msgText(sliceError)}
          </div>
        )}

        {sliceResult && (
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <div style={rowWrapStyle}>
              <span style={badgeStyle}>
                {tr('Neo: {file}:{line}', { file: sliceResult.anchor.file, line: sliceResult.anchor.line })}
                {sliceResult.anchor.binding_name ? ` · ${sliceResult.anchor.binding_name}` : ''}
              </span>
              <span style={badgeStyle}>
                {tr('Trong slice: {n} dòng', { n: sliceResult.included_lines.length })}
              </span>
              <span style={badgeStyle}>
                {tr('Làm mờ ngoài slice: {n} dòng', { n: sliceResult.excluded_lines.length })}
              </span>
              {sliceResult.partial_cfg && (
                <span style={{ ...badgeStyle, borderColor: 'var(--amber, #d97706)', color: 'var(--amber, #d97706)' }}>
                  {tr('CFG một phần')}{sliceResult.missing_reason ? ` · ${sliceResult.missing_reason}` : ''}
                </span>
              )}
            </div>

            {sliceResult.included_lines.length > 0 && (
              <div style={rowWrapStyle}>
                <span className="muted small">{tr('Dòng trong lát cắt:')}</span>
                {sliceResult.included_lines.map((lineNum) => (
                  <button
                    key={`inc-line-${lineNum}`}
                    type="button"
                    className="kind-chip"
                    onClick={() => onOpenCode?.(sliceResult.anchor.file, lineNum)}
                  >
                    {`L${lineNum}`}
                  </button>
                ))}
              </div>
            )}

            {sliceResult.control_conditions.length > 0 && (
              <div style={rowWrapStyle}>
                <span className="muted small">{tr('Điều kiện chi phối:')}</span>
                {sliceResult.control_conditions.map((cond) => (
                  <button
                    key={`cond-${cond.line}-${cond.condition}-${cond.branch ?? ''}`}
                    type="button"
                    className="kind-chip"
                    onClick={() => onOpenCode?.(sliceResult.anchor.file, cond.line)}
                  >
                    {`L${cond.line}: ${cond.condition}${cond.branch ? ` [${cond.branch}]` : ''}`}
                  </button>
                ))}
              </div>
            )}

            {Array.isArray(sliceResult.cfg_nodes) && sliceResult.cfg_nodes.length > 0 && (
              <div style={rowWrapStyle} aria-label={tr('Mini CFG')}>
                <span className="muted small">{tr('Khối CFG ({n}):', { n: sliceResult.cfg_nodes.length })}</span>
                {sliceResult.cfg_nodes.map((cfgNode: TaintCfgNode) => (
                  <button
                    key={`cfg-${cfgNode.id}`}
                    type="button"
                    className="kind-chip"
                    title={[
                      cfgNode.dominator_id ? `dom: ${cfgNode.dominator_id}` : '',
                      cfgNode.post_dominator_id ? `pdom: ${cfgNode.post_dominator_id}` : ''
                    ].filter(Boolean).join(' · ') || cfgNode.label}
                    onClick={() => onOpenCode?.(cfgNode.file || sliceResult.anchor.file, cfgNode.line_start)}
                  >
                    {`${cfgNode.label} (L${cfgNode.line_start}–${cfgNode.line_end})`}
                  </button>
                ))}
              </div>
            )}
          </div>
        )}
      </div>

      {/* Thanh bật/tắt mô phỏng What-if sanitizer (F03) */}
      <div
        className="taint-whatif-bar"
        style={{
          ...cardStyle,
          background: whatIfEnabled ? 'var(--amber-soft, rgba(217, 119, 6, 0.08))' : 'var(--panel, var(--color-surface))',
          borderColor: whatIfEnabled ? 'var(--amber, #d97706)' : 'var(--color-border)',
          padding: 8
        }}
      >
        <div style={{ ...rowWrapStyle, justifyContent: 'space-between' }}>
          <div style={rowWrapStyle}>
            <button
              type="button"
              role="switch"
              aria-checked={whatIfEnabled}
              aria-label={tr('Bật tắt mô phỏng What-if sanitizer')}
              className={`btn-action${whatIfEnabled ? ' current' : ''}`}
              onClick={handleToggleWhatIf}
            >
              {whatIfEnabled ? tr('What-if: ĐANG BẬT') : tr('What-if: ĐANG TẮT')}
            </button>
            <span
              className="taint-whatif-disclaimer small"
              role="status"
              style={{
                ...badgeStyle,
                borderColor: 'var(--amber, #d97706)',
                color: 'var(--amber, #d97706)',
                fontWeight: 600
              }}
            >
              {tr(WHAT_IF_DISCLAIMER_TEXT)}
            </span>
          </div>

          {whatIfEnabled && (
            <button
              type="button"
              className="btn-action"
              disabled={simulateLoading}
              onClick={() => { void runSimulationWithRules(whatIfRules) }}
            >
              {simulateLoading ? tr('Đang mô phỏng…') : tr('Chạy mô phỏng')}
            </button>
          )}
        </div>

        <div style={rowWrapStyle}>
          <input
            type="text"
            aria-label={tr('Tên hàm sanitizer giả định')}
            placeholder={tr('Hàm sanitizer (vd: clean)')}
            style={{ ...inputStyle, flex: '1 1 130px' }}
            value={newRuleFn}
            onChange={(e) => setNewRuleFn(e.target.value)}
          />
          <input
            type="text"
            aria-label={tr('Chữ ký hàm sanitizer')}
            placeholder={tr('Chữ ký (vd: clean(x: string): string)')}
            style={{ ...inputStyle, flex: '1 1 160px' }}
            value={newRuleSig}
            onChange={(e) => setNewRuleSig(e.target.value)}
          />
          <input
            type="text"
            aria-label={tr('Thuộc tính được làm sạch')}
            placeholder={tr('Thuộc tính làm sạch (vd: obj.a)')}
            style={{ ...inputStyle, flex: '1 1 140px' }}
            value={newRuleClears}
            onChange={(e) => setNewRuleClears(e.target.value)}
          />
          <button type="button" className="btn-action" onClick={handleAddRule}>
            {tr('Thêm luật giả định')}
          </button>
        </div>

        {whatIfRules.length > 0 && (
          <div style={rowWrapStyle} aria-label={tr('Danh sách luật sanitizer giả định')}>
            {whatIfRules.map((rule) => (
              <div key={rule.id} style={badgeStyle}>
                <button
                  type="button"
                  className="link small"
                  aria-pressed={rule.enabled}
                  onClick={() => handleToggleRule(rule.id)}
                >
                  {rule.enabled ? '✓' : '○'} {rule.function_name}
                  {rule.signature ? ` (${rule.signature})` : ''}
                  {rule.clears_property_paths?.length ? ` → sạch [${rule.clears_property_paths.join(', ')}]` : ''}
                </button>
                <button
                  type="button"
                  aria-label={tr('Xoá luật {name}', { name: rule.function_name })}
                  className="link small"
                  onClick={() => handleRemoveRule(rule.id)}
                >
                  ✕
                </button>
              </div>
            ))}
          </div>
        )}

        {simulateError && (
          <div role="alert" className="error small" style={{ overflowWrap: 'anywhere' }}>
            {msgText(simulateError)}
          </div>
        )}

        {whatIfEnabled && simulationResult && (
          <div style={{ ...rowWrapStyle, fontSize: 12 }} role="status">
            <span style={badgeStyle}>
              {tr('Gốc: {v} ({n} đường)', {
                v: simulationResult.baseline_verdict,
                n: simulationResult.baseline_path_ids.length
              })}
            </span>
            <span style={badgeStyle}>
              {tr('Sau mô phỏng: {v} ({n} đường còn lại)', {
                v: simulationResult.simulated_verdict,
                n: simulationResult.remaining_paths.length
              })}
            </span>
            <span style={badgeStyle}>
              {tr('Đã loại: {n}', { n: simulationResult.eliminated_path_ids.length })}
              {simulationResult.eliminated_path_ids.length > 0
                ? ` (${simulationResult.eliminated_path_ids.join(', ')})`
                : ''}
            </span>
            {simulationResult.disclaimer && simulationResult.disclaimer !== WHAT_IF_DISCLAIMER_TEXT && (
              <span className="muted small" style={{ overflowWrap: 'anywhere' }}>
                {simulationResult.disclaimer}
              </span>
            )}
          </div>
        )}
      </div>

      {/* Danh sách đường truyền taint & exclusions_preserved (F01) */}
      {(baselineTrace || simulationResult) && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
          <div style={{ ...rowWrapStyle, justifyContent: 'space-between' }}>
            <strong className="small">
              {tr('Đường truyền dữ liệu ({n})', { n: activePaths.length })}
              {whatIfEnabled && simulationResult ? ` · ${tr('Đang xem kết quả mô phỏng')}` : ` · ${tr('Kết quả gốc')}`}
            </strong>
            {baselineTrace?.budget?.exhausted && (
              <span style={{ ...badgeStyle, color: 'var(--amber, #d97706)' }}>
                {tr('Chạm trần phân tích (max_depth={d}, max_paths={p})', {
                  d: baselineTrace.budget.max_depth,
                  p: baselineTrace.budget.max_paths
                })}
              </span>
            )}
          </div>

          {activePaths.length === 0 ? (
            <p className="muted small" style={{ margin: 0 }}>
              {activeVerdict === 'NO_FLOW'
                ? tr('Không tìm thấy đường truyền dữ liệu trong phạm vi đã phân tích.')
                : tr('Không có đường truyền dữ liệu còn lại.')}
            </p>
          ) : (
            activePaths.map((path) => (
              <article
                key={path.id}
                data-path-id={path.id}
                style={{
                  ...cardStyle,
                  padding: 8,
                  background: 'var(--panel, var(--color-surface))'
                }}
              >
                <div style={{ ...rowWrapStyle, justifyContent: 'space-between' }}>
                  <div style={rowWrapStyle}>
                    <code className="small">{path.id}</code>
                    <span className="small muted">
                      {tr('L{src} → L{sink}', { src: path.source_line, sink: path.sink_line })}
                    </span>
                    {path.branch_reason && (
                      <span style={badgeStyle}>{path.branch_reason}</span>
                    )}
                    {path.sanitizers_hit.map((san) => (
                      <span key={`${path.id}-san-${san}`} style={badgeStyle}>
                        {tr('Sanitizer: {name}', { name: san })}
                      </span>
                    ))}
                  </div>
                  <span style={badgeStyle}>
                    {path.reaches_sink ? tr('Tới đích') : tr('Bị chặn trước đích')}
                  </span>
                </div>

                {path.exclusions_preserved.length > 0 && (
                  <div style={rowWrapStyle} aria-label={tr('Thuộc tính loại trừ được bảo toàn')}>
                    <span className="small muted">{tr('exclusions_preserved:')}</span>
                    {path.exclusions_preserved.map((excl) => (
                      <span
                        key={`${path.id}-excl-${excl}`}
                        data-exclusion={excl}
                        style={{
                          ...badgeStyle,
                          background: 'var(--success-soft, rgba(22, 163, 74, 0.12))',
                          borderColor: 'var(--green, #16a34a)',
                          color: 'var(--green, #16a34a)'
                        }}
                      >
                        {excl}
                      </span>
                    ))}
                  </div>
                )}

                <ol style={{ margin: 0, paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 4 }}>
                  {path.steps.map((step) => {
                    const propText = step.property_path?.length ? step.property_path.join('.') : null
                    return (
                      <li
                        key={`${path.id}-step-${step.order}-${step.file}-${step.line}-${step.kind}`}
                        style={{ fontSize: 12, overflowWrap: 'anywhere' }}
                      >
                        <div style={rowWrapStyle}>
                          <span style={badgeStyle}>{stepKindLabel(step.kind)}</span>
                          {step.binding_name && (
                            <code className="small">
                              {step.binding_name}{propText ? `.${propText}` : ''}
                            </code>
                          )}
                          {!step.binding_name && propText && (
                            <code className="small">{propText}</code>
                          )}
                          <button
                            type="button"
                            className="link small"
                            onClick={() => handleUseStepForSlice(step)}
                          >
                            {`${step.file}:${step.line}${step.col != null ? `:${step.col}` : ''}`}
                          </button>
                          {!step.in_model && (
                            <span style={{ ...badgeStyle, color: 'var(--amber, #d97706)' }}>
                              {tr('Ngoài mô hình')}
                            </span>
                          )}
                          {step.branch_condition && (
                            <span className="muted small">{tr('khi ({cond})', { cond: step.branch_condition })}</span>
                          )}
                          {step.reason && (
                            <span className="muted small">{step.reason}</span>
                          )}
                          {step.exclusions && step.exclusions.length > 0 && (
                            <span className="small muted">
                              {tr('đã loại trừ: {items}', { items: step.exclusions.join(', ') })}
                            </span>
                          )}
                        </div>
                      </li>
                    )
                  })}
                </ol>
              </article>
            ))
          )}
        </div>
      )}

      {/* Khoảng mù phân tích (gaps) */}
      {activeGaps.length > 0 && (
        <div
          className="taint-gaps-section"
          aria-label={tr('Khoảng mù phân tích')}
          style={{
            ...cardStyle,
            padding: 8,
            background: 'var(--amber-soft, rgba(217, 119, 6, 0.08))',
            borderColor: 'var(--amber, #d97706)'
          }}
        >
          <strong className="small">{tr('Khoảng mù ({n})', { n: activeGaps.length })}</strong>
          <ul style={{ margin: 0, paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 4 }}>
            {activeGaps.map((gap) => (
              <li
                key={`gap-${gap.kind}-${gap.file ?? ''}-${gap.line ?? ''}-${gap.symbol ?? ''}-${gap.detail}`}
                style={{ fontSize: 12, overflowWrap: 'anywhere' }}
              >
                <div style={rowWrapStyle}>
                  <span style={badgeStyle}>{gapKindLabel(gap.kind)}</span>
                  {gap.symbol && <code className="small">{gap.symbol}</code>}
                  {gap.file && gap.line != null && (
                    <button
                      type="button"
                      className="link small"
                      onClick={() => onOpenCode?.(gap.file as string, gap.line as number)}
                    >
                      {`${gap.file}:${gap.line}`}
                    </button>
                  )}
                  <span>{gap.detail}</span>
                </div>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  )
}
