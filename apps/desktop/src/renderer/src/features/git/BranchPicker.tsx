import type { GitCommit } from '@nexgraph/contracts/api'
import { type ReactElement, useEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { tr } from '../../i18n/strings'
import { errorMsg } from '../../shared/lib/errorText'
import { fuzzyFilter } from '../../shared/lib/fuzzy'
import { msg, msgText, type Message } from '../../shared/lib/messages'
import { Icon } from '../../shared/ui/icons'
import { Highlight, Picker } from '../../shared/ui/Picker'

type BranchChoice = { name: string; create: boolean }

type CompareChoice = {
  ref: string
  label: string
  detail?: string
  kind: 'branch' | 'commit' | 'special' | 'custom'
}

export interface BranchCompareSelection {
  base: string
  head: string
}

export interface BranchPickerCommitRef {
  sha: string
  short_sha?: string
  subject?: string
}

export interface BranchPickerProps {
  projectId: string
  onClose: () => void
  onChanged?: () => void
  /** 'switch' giữ nguyên luồng chuyển nhánh mặc định; 'compare' chọn 2 mốc đưa vào so sánh kiến trúc. */
  mode?: 'switch' | 'compare'
  /** Cho phép chuyển qua lại giữa 'switch' và 'compare' ngay trong hộp chọn khi có `onCompare`. */
  allowModeSwitch?: boolean
  initialBase?: string
  initialHead?: string
  commits?: readonly BranchPickerCommitRef[]
  onCompare?: (selection: BranchCompareSelection) => void
}

const SAFE_COMPARE_REF_RE = /^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._/+\-~^]{1,256}$/

function isValidCompareRef(raw: string): boolean {
  const trimmed = raw.trim()
  return (
    trimmed.length > 0 &&
    !trimmed.startsWith('-') &&
    !trimmed.startsWith('/') &&
    !trimmed.endsWith('/') &&
    !trimmed.endsWith('.') &&
    !trimmed.endsWith('.lock') &&
    SAFE_COMPARE_REF_RE.test(trimmed)
  )
}

export function BranchPicker({
  projectId,
  onClose,
  onChanged,
  mode: initialMode = 'switch',
  allowModeSwitch = false,
  initialBase = 'HEAD~1',
  initialHead = 'HEAD',
  commits: injectedCommits,
  onCompare
}: BranchPickerProps) {
  const api = window.nexgraph.git
  const [mode, setMode] = useState<'switch' | 'compare'>(initialMode)
  const [result, setResult] = useState<{ projectId: string; branches: string[] | null; error: Message | null }>({
    projectId,
    branches: null,
    error: null
  })
  const [commitHistory, setCommitHistory] = useState<{ projectId: string; commits: BranchPickerCommitRef[] }>({
    projectId,
    commits: []
  })
  const [actionError, setActionError] = useState<{ projectId: string; message: Message } | null>(null)
  const [busy, setBusy] = useState(false)
  const [baseRef, setBaseRef] = useState(initialBase)
  const [headRef, setHeadRef] = useState(initialHead)
  const [activeSlot, setActiveSlot] = useState<'base' | 'head'>('base')

  const busyRef = useRef(false)
  const currentProject = useRef(projectId)
  const mounted = useRef(true)
  currentProject.current = projectId

  useEffect(() => {
    setMode(initialMode)
  }, [initialMode])

  useEffect(() => {
    setBaseRef(initialBase)
  }, [initialBase])

  useEffect(() => {
    setHeadRef(initialHead)
  }, [initialHead])

  useEffect(() => {
    mounted.current = true
    return () => {
      mounted.current = false
    }
  }, [])

  // Đóng mọi popover menu đang mở (vd. menu tìm kiếm nhanh ở header) khi mở BranchPicker.
  useEffect(() => {
    if (typeof document === 'undefined' || !document.body) return
    const dismissEvent = typeof PointerEvent === 'function'
      ? new PointerEvent('pointerdown', { bubbles: true })
      : new Event('pointerdown', { bubbles: true })
    document.body.dispatchEvent(dismissEvent)
  }, [])

  useEffect(() => {
    let active = true
    setResult({ projectId, branches: null, error: null })
    if (!api) {
      setResult({ projectId, branches: null, error: msg('Git không dùng được ở chế độ này.') })
    } else {
      api
        .branches(projectId)
        .then((branches) => {
          if (active) setResult({ projectId, branches, error: null })
        })
        .catch((error: unknown) => {
          if (active) setResult({ projectId, branches: null, error: errorMsg(error) })
        })
    }
    return () => {
      active = false
    }
  }, [api, projectId])

  useEffect(() => {
    if (mode !== 'compare' || injectedCommits !== undefined || !api?.history) return
    let active = true
    api
      .history(projectId, false)
      .then((items: GitCommit[]) => {
        if (!active) return
        setCommitHistory({
          projectId,
          commits: items.slice(0, 30).map((c) => ({
            sha: c.sha,
            short_sha: c.sha.slice(0, 7),
            subject: c.subject
          }))
        })
      })
      .catch(() => {
        /* giữ danh sách nhánh khi không đọc được commit history */
      })
    return () => {
      active = false
    }
  }, [api, injectedCommits, mode, projectId])

  const branches = result.projectId === projectId ? result.branches : null
  const loadError = result.projectId === projectId ? result.error : null
  const error = (actionError?.projectId === projectId ? actionError.message : null) ?? loadError
  const loading = !branches && !loadError
  const choices: BranchChoice[] = busy ? [] : (branches ?? []).map((name) => ({ name, create: false }))

  const effectiveCommits = useMemo(
    () => (injectedCommits !== undefined ? injectedCommits : commitHistory.projectId === projectId ? commitHistory.commits : []),
    [commitHistory, injectedCommits, projectId]
  )

  const compareChoices: CompareChoice[] = useMemo(() => {
    const out: CompareChoice[] = [
      { ref: 'HEAD', label: 'HEAD', detail: tr('Mốc hiện tại'), kind: 'special' },
      { ref: 'HEAD~1', label: 'HEAD~1', detail: tr('Commit trước HEAD'), kind: 'special' }
    ]
    const seen = new Set<string>(['HEAD', 'HEAD~1'])
    for (const b of branches ?? []) {
      if (seen.has(b)) continue
      seen.add(b)
      out.push({ ref: b, label: b, detail: tr('Nhánh'), kind: 'branch' })
    }
    for (const c of effectiveCommits) {
      if (!c.sha || seen.has(c.sha)) continue
      seen.add(c.sha)
      out.push({
        ref: c.sha,
        label: c.short_sha || c.sha.slice(0, 7),
        detail: c.subject,
        kind: 'commit'
      })
    }
    return out
  }, [branches, effectiveCommits])

  const pick = async (choice: BranchChoice) => {
    if (!api || !branches || busyRef.current || currentProject.current !== projectId) return
    busyRef.current = true
    setBusy(true)
    setActionError(null)
    let switched = false
    try {
      await api.switchBranch(projectId, choice.name, choice.create)
      switched = true
    } catch (err) {
      if (mounted.current && currentProject.current === projectId) {
        setActionError({ projectId, message: errorMsg(err) })
      }
    } finally {
      busyRef.current = false
      if (mounted.current) setBusy(false)
    }
    if (!switched) return
    window.dispatchEvent(new CustomEvent('nexgraph:git-changed', { detail: projectId }))
    if (mounted.current && currentProject.current === projectId) {
      onChanged?.()
      onClose()
    }
  }

  const pickCompareRef = (choice: CompareChoice) => {
    const clean = choice.ref.trim()
    if (!isValidCompareRef(clean)) {
      setActionError({
        projectId,
        message: msg('Ref “{ref}” không hợp lệ — không dùng tiền tố "-" hoặc ký tự cấm.', { ref: clean })
      })
      return
    }
    setActionError(null)
    if (activeSlot === 'base') {
      setBaseRef(clean)
      setActiveSlot('head')
    } else {
      setHeadRef(clean)
    }
  }

  const submitCompare = () => {
    if (!isValidCompareRef(baseRef) || !isValidCompareRef(headRef)) {
      setActionError({
        projectId,
        message: msg('Cần chọn đủ 2 mốc hợp lệ (Base và Head) trước khi so sánh.')
      })
      return
    }
    setActionError(null)
    onCompare?.({ base: baseRef.trim(), head: headRef.trim() })
    onClose()
  }

  const renderModal = (node: ReactElement) =>
    typeof document !== 'undefined' && document.body ? createPortal(node, document.body) : node

  if (mode === 'compare') {
    const compareLabel =
      activeSlot === 'base'
        ? tr('Chọn mốc Trước (Base) cho so sánh kiến trúc')
        : tr('Chọn mốc Sau (Head) cho so sánh kiến trúc')

    return renderModal(
      <div className="git-branch-container" aria-busy={loading}>
        <Picker
          label={compareLabel}
          placeholder={tr('Tìm nhánh, commit SHA hoặc nhập ref (vd: HEAD~1, main)…')}
          className="git-branch-picker"
          items={compareChoices}
          itemKey={(item) => `${item.kind}:${item.ref}`}
          itemText={(item) => `${item.label} ${item.ref} ${item.detail ?? ''}`}
          filter={(items, query) => {
            const matches = fuzzyFilter(items, query, (item) => `${item.label} ${item.ref} ${item.detail ?? ''}`)
            const trimmed = query.trim()
            if (trimmed && !items.some((it) => it.ref === trimmed || it.label === trimmed)) {
              matches.push({
                item: { ref: trimmed, label: trimmed, detail: tr('Dùng ref tuỳ chọn'), kind: 'custom' },
                positions: []
              })
            }
            return matches
          }}
          empty={loading ? tr('Đang tải nhánh và commit…') : tr('Không có nhánh hoặc commit phù hợp.')}
          error={error ? msgText(error) : undefined}
          onCancel={onClose}
          onPick={pickCompareRef}
          renderItem={(item, positions) => (
            <>
              <Icon name={item.kind === 'commit' ? 'commit' : 'branch'} size={14} />
              <span className="git-branch-name">
                <Highlight text={item.label} positions={positions} />
              </span>
              {item.detail && <small>{item.detail}</small>}
            </>
          )}
          footer={() => (
            <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 6, width: '100%' }}>
              <button
                type="button"
                aria-pressed={activeSlot === 'base'}
                onClick={() => setActiveSlot('base')}
                style={{
                  border: '1px solid var(--color-border)',
                  background: activeSlot === 'base' ? 'var(--accent-soft)' : undefined,
                  color: activeSlot === 'base' ? 'var(--blue)' : undefined
                }}
              >
                {tr('Trước')}: <strong className="mono">{baseRef || '—'}</strong>
              </button>
              <button
                type="button"
                aria-label={tr('Hoán đổi 2 mốc')}
                onClick={() => {
                  const prevBase = baseRef
                  setBaseRef(headRef)
                  setHeadRef(prevBase)
                }}
              >
                ⇄
              </button>
              <button
                type="button"
                aria-pressed={activeSlot === 'head'}
                onClick={() => setActiveSlot('head')}
                style={{
                  border: '1px solid var(--color-border)',
                  background: activeSlot === 'head' ? 'var(--accent-soft)' : undefined,
                  color: activeSlot === 'head' ? 'var(--blue)' : undefined
                }}
              >
                {tr('Sau')}: <strong className="mono">{headRef || '—'}</strong>
              </button>
              <span style={{ flex: 1 }} />
              {allowModeSwitch && (
                <button type="button" onClick={() => setMode('switch')}>
                  {tr('Chuyển nhánh')}
                </button>
              )}
              <button
                type="button"
                disabled={!baseRef.trim() || !headRef.trim()}
                onClick={submitCompare}
                style={{
                  background: 'var(--button-primary)',
                  color: 'var(--on-primary)',
                  padding: '2px 10px'
                }}
              >
                {tr('So sánh kiến trúc')}
              </button>
            </div>
          )}
        />
      </div>
    )
  }

  return renderModal(
    <div className="git-branch-container" aria-busy={busy || loading}>
      <Picker
        label={tr('Chuyển nhánh')}
        placeholder={tr('Tìm hoặc tạo nhánh…')}
        className="git-branch-picker"
        items={choices}
        itemKey={(item) => `${item.create ? 'create' : 'branch'}:${item.name}`}
        itemText={(item) => item.name}
        filter={(items, query) => {
          const matches = fuzzyFilter(items, query, (item) => item.name)
          const name = query.trim()
          if (branches && !busy && name && !branches.includes(name)) matches.push({ item: { name, create: true }, positions: [] })
          return matches
        }}
        empty={
          busy
            ? tr('Đang chuyển nhánh…')
            : loading
              ? tr('Đang tải nhánh…')
              : loadError
                ? tr('Không thể tải nhánh.')
                : tr('Không có nhánh.')
        }
        error={error ? msgText(error) : undefined}
        onCancel={() => {
          if (!busyRef.current) onClose()
        }}
        onPick={(item) => void pick(item)}
        renderItem={(item, positions) =>
          item.create ? (
            <>
              <Icon name="plus" size={14} />
              <span className="git-branch-create">{tr('Tạo nhánh “{name}” từ HEAD', { name: item.name })}</span>
            </>
          ) : (
            <>
              <Icon name="branch" size={14} />
              <span className="git-branch-name">
                <Highlight text={item.name} positions={positions} />
              </span>
            </>
          )
        }
        footer={
          allowModeSwitch && onCompare
            ? () => (
                <button type="button" onClick={() => setMode('compare')}>
                  {tr('So sánh 2 mốc…')}
                </button>
              )
            : undefined
        }
      />
    </div>
  )
}
