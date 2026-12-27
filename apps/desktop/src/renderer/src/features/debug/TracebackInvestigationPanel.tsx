import type { DebugFrame } from '@nexgraph/contracts/api'
import type {
  TracebackFrame,
  TracebackFrameCandidate,
  TracebackInvestigationResult
} from '@nexgraph/contracts/m3-analysis'
import { useEffect, useMemo, useState } from 'react'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { type Message, msg, msgText } from '../../shared/lib/messages'

export interface TracebackPanelApi {
  investigate?: (
    projectId: string,
    opts: { rawTraceback: string; selectedCandidates?: Record<number, string> }
  ) => Promise<TracebackInvestigationResult>
  pinHypothesis?: (
    projectId: string,
    payload: { title: string; hypothesis: string; result: TracebackInvestigationResult }
  ) => Promise<void>
}

function resolveTracebackApi(override?: TracebackPanelApi): TracebackPanelApi {
  if (override) return override
  const win = (window as unknown as {
    nexgraph?: {
      debug?: Record<string, unknown>
      study?: {
        saveInvestigation?: (pid: string, input: Record<string, unknown>) => Promise<unknown>
      }
    }
  }).nexgraph
  const dbg = win?.debug ?? {}
  const investigate = (
    typeof dbg.tracebackInvestigate === 'function'
      ? dbg.tracebackInvestigate
      : typeof dbg.investigateTraceback === 'function'
        ? dbg.investigateTraceback
        : undefined
  ) as TracebackPanelApi['investigate']
  const saveInv = win?.study?.saveInvestigation
  const pinHypothesis: TracebackPanelApi['pinHypothesis'] = saveInv
    ? async (projectId, payload) => {
        await saveInv(projectId, {
          title: payload.title,
          status: 'open',
          hypothesis: payload.hypothesis,
          questions: payload.result.suggested_checks.map((q, idx) => ({
            id: `tb-q-${idx + 1}`,
            text: q,
            open: true
          })),
          evidence: payload.result.frames
            .filter((f) => f.in_project && f.rel_path)
            .map((f, idx) => ({
              id: `tb-ev-${idx + 1}`,
              role: 'supporting',
              label: `${f.rel_path}:${f.line ?? 1}`,
              file: f.rel_path,
              line: f.line ?? 1,
              nodeId: f.node_id ?? null,
              note: f.function_name ?? f.raw_line
            })),
          old_content: '',
          new_content: payload.hypothesis
        })
      }
    : undefined
  return { investigate, pinHypothesis }
}

function formatLiveFramesToTraceback(frames: readonly DebugFrame[]): string {
  return frames
    .map((f) => `  File "${f.file ?? '<outside>'}", line ${f.line}, in ${f.name}`)
    .join('\n')
}

function resolvedCandidateForFrame(
  frame: TracebackFrame,
  selectedCandidates: Record<number, string>
): TracebackFrameCandidate | null {
  const pickedPath = selectedCandidates[frame.index]
  if (pickedPath) {
    const matched = frame.candidates.find((c) => c.file === pickedPath)
    if (matched) return matched
  }
  if (!frame.ambiguous_basename && frame.selected_candidate) {
    return frame.selected_candidate
  }
  return null
}

export interface TracebackInvestigationPanelProps {
  projectId: string
  liveFrames?: readonly DebugFrame[]
  api?: TracebackPanelApi
  onOpenFile: (file: string, line: number) => void
  onOpenFlow?: (flowId: number) => void
}

export function TracebackInvestigationPanel({
  projectId,
  liveFrames = [],
  api: apiOverride,
  onOpenFile,
  onOpenFlow
}: TracebackInvestigationPanelProps) {
  const api = useMemo(() => resolveTracebackApi(apiOverride), [apiOverride])
  const [rawTraceback, setRawTraceback] = useState('')
  const [selectedCandidates, setSelectedCandidates] = useState<Record<number, string>>({})
  const [result, setResult] = useState<TracebackInvestigationResult | null>(null)
  const [analyzing, setAnalyzing] = useState(false)
  const [error, setError] = useState<Message | null>(null)
  const [hypothesisText, setHypothesisText] = useState('')
  const [pinning, setPinning] = useState(false)
  const [pinnedNotice, setPinnedNotice] = useState<string | null>(null)

  useEffect(() => {
    void projectId
    setRawTraceback('')
    setSelectedCandidates({})
    setResult(null)
    setError(null)
    setHypothesisText('')
    setPinnedNotice(null)
  }, [projectId])

  const runInvestigation = async (
    textToAnalyze: string,
    selections: Record<number, string>
  ) => {
    if (!textToAnalyze.trim()) {
      setError(msg('Vui lòng dán nội dung traceback để phân tích.'))
      return
    }
    if (!api.investigate) {
      setError(msg('Chức năng điều tra traceback chưa sẵn sàng.'))
      return
    }
    setAnalyzing(true)
    setError(null)
    setPinnedNotice(null)
    try {
      const res = await api.investigate(projectId, {
        rawTraceback: textToAnalyze,
        ...(Object.keys(selections).length > 0 ? { selectedCandidates: selections } : {})
      })
      setResult(res)
    } catch (e) {
      setError(errorMsg(e))
    } finally {
      setAnalyzing(false)
    }
  }

  const handleSelectCandidate = async (frameIndex: number, candidateFile: string) => {
    const nextSelections = { ...selectedCandidates, [frameIndex]: candidateFile }
    setSelectedCandidates(nextSelections)
    if (rawTraceback.trim() && api.investigate) {
      await runInvestigation(rawTraceback, nextSelections)
    }
  }

  const handlePinHypothesis = async () => {
    if (!result) return
    const text = hypothesisText.trim()
    if (!text) {
      setError(msg('Nhập nội dung giả thuyết trước khi ghim.'))
      return
    }
    if (!api.pinHypothesis) {
      setError(msg('Chưa kết nối kho giả thuyết điều tra.'))
      return
    }
    setPinning(true)
    setError(null)
    try {
      await api.pinHypothesis(projectId, {
        title: text.slice(0, 80),
        hypothesis: text,
        result
      })
      setPinnedNotice(text)
    } catch (e) {
      setError(errorMsg(e))
    } finally {
      setPinning(false)
    }
  }

  const ambiguousUnresolvedCount = useMemo(() => {
    if (!result) return 0
    return result.frames.filter(
      (f) => f.in_project && f.ambiguous_basename && !resolvedCandidateForFrame(f, selectedCandidates)
    ).length
  }, [result, selectedCandidates])

  return (
    <section
      aria-label={tr('Điều tra traceback 4 bước')}
      className="tb-panel"
      style={{ display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0, maxWidth: '100%', overflowX: 'hidden' }}
    >
      {error && (
        <p role="alert" className="dbg-error" style={{ margin: 0 }}>
          {msgText(error)}
        </p>
      )}

      {/* Bước 1: Dán hoặc chọn traceback */}
      <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
        <strong style={{ fontSize: 12 }}>{tr('Bước 1 · Dán hoặc chọn traceback đã lọc')}</strong>
        <textarea
          aria-label={tr('Nội dung traceback')}
          rows={4}
          placeholder={tr('Dán stack trace / traceback vào đây…')}
          value={rawTraceback}
          onChange={(e) => setRawTraceback(e.target.value)}
          style={{ width: '100%', boxSizing: 'border-box', fontFamily: 'var(--font-mono, monospace)', fontSize: 11, padding: 6 }}
        />
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
          <button
            type="button"
            className="primary"
            disabled={analyzing || !rawTraceback.trim()}
            onClick={() => {
              setSelectedCandidates({})
              void runInvestigation(rawTraceback, {})
            }}
          >
            {analyzing ? tr('Đang phân tích…') : tr('Phân tích traceback')}
          </button>
          {liveFrames.length > 0 && (
            <button
              type="button"
              className="btn-action"
              onClick={() => {
                const formatted = formatLiveFramesToTraceback(liveFrames)
                setRawTraceback(formatted)
                setSelectedCandidates({})
              }}
            >
              {tr('Lấy từ ngăn xếp đang dừng')}
            </button>
          )}
        </div>
      </div>

      {result && (
        <>
          {(result.separator_truncated || result.raw_truncated || result.stale) && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6 }}>
              {result.separator_truncated && (
                <span
                  role="status"
                  className="tb-badge-separator-truncated"
                  style={{ padding: '2px 8px', borderRadius: 4, border: '1px solid var(--warning, #d97706)', fontSize: 11, fontWeight: 600 }}
                >
                  {tr('Cắt cụt tại dòng phân cách')}
                </span>
              )}
              {result.raw_truncated && (
                <span
                  role="status"
                  style={{ padding: '2px 8px', borderRadius: 4, border: '1px solid var(--color-border)', fontSize: 11 }}
                >
                  {tr('Nội dung traceback đã bị cắt bớt')}
                </span>
              )}
              {result.stale && (
                <span
                  role="alert"
                  style={{ padding: '2px 8px', borderRadius: 4, border: '1px solid var(--red, #e5484d)', fontSize: 11 }}
                >
                  {tr('Mã nguồn đã thay đổi — kết quả ở trạng thái cũ')}
                </span>
              )}
            </div>
          )}

          {/* Bước 2: Xác nhận frame từ điểm lỗi */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between', gap: 8, minWidth: 0 }}>
              <strong style={{ fontSize: 12 }}>{tr('Bước 2 · Xác nhận frame ({count})', { count: result.frames.length })}</strong>
              {ambiguousUnresolvedCount > 0 && (
                <span className="muted small" role="status">
                  {tr('Còn {count} frame trùng tên tệp cần bạn chọn', { count: ambiguousUnresolvedCount })}
                </span>
              )}
            </div>

            {result.frames.length === 0 ? (
              <p className="muted small" style={{ margin: 0 }}>{tr('Không trích xuất được frame hợp lệ nào.')}</p>
            ) : (
              <ol style={{ margin: 0, paddingLeft: 18, display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0, maxWidth: '100%' }}>
                {result.frames.map((frame) => {
                  const chosen = resolvedCandidateForFrame(frame, selectedCandidates)
                  const targetFile = frame.in_project
                    ? (chosen?.file ?? (!frame.ambiguous_basename ? frame.rel_path : null))
                    : null
                  const targetLine = chosen?.line ?? frame.line ?? 1
                  return (
                    <li key={`${frame.index}:${frame.raw_line}`} style={{ fontSize: 12, minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere' }}>
                      <div style={{ display: 'flex', alignItems: 'flex-start', justifyContent: 'space-between', gap: 6, flexWrap: 'wrap', minWidth: 0, maxWidth: '100%' }}>
                        <div style={{ flex: '1 1 120px', minWidth: 0, maxWidth: '100%', overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
                          <b>{frame.function_name ?? tr('(ẩn danh)')}</b>{' '}
                          <span className="muted">
                            {targetFile ?? frame.file_raw ?? tr('(không rõ tệp)')}
                            {frame.line != null ? `:${frame.line}` : ''}
                            {frame.col != null ? `:${frame.col}` : ''}
                          </span>
                          {!frame.in_project && (
                            <span style={{ marginLeft: 6, fontSize: 11 }} className="muted">
                              [{tr('Ngoài dự án')}]
                            </span>
                          )}
                          {frame.stale && (
                            <span style={{ marginLeft: 6, fontSize: 11, color: 'var(--warning, #d97706)' }}>
                              [{tr('Cũ')}]
                            </span>
                          )}
                        </div>
                        {frame.in_project && targetFile && (
                          <button
                            type="button"
                            className="btn-action"
                            onClick={() => onOpenFile(targetFile, targetLine)}
                          >
                            {tr('Mở mã')}
                          </button>
                        )}
                      </div>

                      {frame.in_project && frame.ambiguous_basename && frame.candidates.length > 0 && (
                        <div
                          role="group"
                          aria-label={tr('Chọn tệp cho frame {n}', { n: frame.index + 1 })}
                          style={{ marginTop: 4, padding: '6px 8px', borderRadius: 4, border: '1px solid var(--warning, #d97706)', display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}
                        >
                          <span style={{ fontSize: 11, fontWeight: 600 }}>
                            {tr('Trùng tên tệp — vui lòng chọn đúng tệp:')}
                          </span>
                          {frame.candidates.map((cand) => {
                            const selected = chosen?.file === cand.file
                            return (
                              <label key={`${frame.index}:${cand.file}:${cand.line}`} style={{ display: 'flex', alignItems: 'flex-start', gap: 6, fontSize: 11, minWidth: 0 }}>
                                <input
                                  type="radio"
                                  name={`tb-cand-${frame.index}`}
                                  checked={selected}
                                  onChange={() => void handleSelectCandidate(frame.index, cand.file)}
                                />
                                <span style={{ minWidth: 0, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
                                  {cand.file}:{cand.line}
                                  {cand.symbol_label ? ` · ${cand.symbol_label}` : ''}
                                </span>
                              </label>
                            )
                          })}
                        </div>
                      )}
                    </li>
                  )
                })}
              </ol>
            )}
          </div>

          {/* Bước 3: Đối chiếu luồng & chẩn đoán liên quan */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
            <strong style={{ fontSize: 12 }}>{tr('Bước 3 · Luồng và chẩn đoán liên quan')}</strong>
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, fontSize: 12 }}>
              {result.linked_flows.length === 0 ? (
                <span className="muted small">{tr('Chưa khớp luồng thực thi nào.')}</span>
              ) : (
                result.linked_flows.map((flowId) => (
                  onOpenFlow ? (
                    <button
                      key={flowId}
                      type="button"
                      className="btn-action"
                      onClick={() => onOpenFlow(flowId)}
                    >
                      {tr('Luồng #{id}', { id: flowId })}
                    </button>
                  ) : (
                    <span key={flowId} className="muted small">{tr('Luồng #{id}', { id: flowId })}</span>
                  )
                ))
              )}
            </div>
            {result.linked_diagnostics.length > 0 && (
              <ul style={{ margin: 0, paddingLeft: 16, fontSize: 12, display: 'flex', flexDirection: 'column', gap: 4, minWidth: 0 }}>
                {result.linked_diagnostics.map((diag) => (
                  <li key={diag.id} style={{ minWidth: 0, overflowWrap: 'anywhere', wordBreak: 'break-word' }}>
                    <button
                      type="button"
                      className="btn-link"
                      style={{ textAlign: 'left', overflowWrap: 'anywhere' }}
                      onClick={() => onOpenFile(diag.file, diag.range.start_line)}
                    >
                      {diag.file}:{diag.range.start_line}
                    </button>{' '}
                    <span>[{diag.severity}] ({diag.origins.join(', ')}) — {diag.message}</span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {/* Bước 4: Kiểm tra gợi ý & Ghim giả thuyết */}
          <div style={{ display: 'flex', flexDirection: 'column', gap: 6, minWidth: 0 }}>
            <strong style={{ fontSize: 12 }}>{tr('Bước 4 · Gợi ý kiểm tra và ghim giả thuyết')}</strong>
            {result.suggested_checks.length > 0 && (
              <ul style={{ margin: 0, paddingLeft: 16, fontSize: 12, minWidth: 0 }}>
                {result.suggested_checks.map((check) => (
                  <li key={check} style={{ minWidth: 0, overflowWrap: 'anywhere' }}>{check}</li>
                ))}
              </ul>
            )}
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap', minWidth: 0 }}>
              <input
                aria-label={tr('Giả thuyết điều tra')}
                placeholder={tr('Ghi nhận giả thuyết từ traceback…')}
                value={hypothesisText}
                onChange={(e) => setHypothesisText(e.target.value)}
                style={{ flex: '1 1 120px', minWidth: 0, maxWidth: '100%' }}
              />
              <button
                type="button"
                className="btn-action"
                disabled={pinning || !hypothesisText.trim()}
                onClick={() => void handlePinHypothesis()}
              >
                {pinning ? tr('Đang ghim…') : tr('Ghim giả thuyết')}
              </button>
            </div>
            {pinnedNotice && (
              <p role="status" className="muted small" style={{ margin: 0 }}>
                {tr('Đã ghim giả thuyết: {text}', { text: pinnedNotice })}
              </p>
            )}
          </div>
        </>
      )}
    </section>
  )
}
