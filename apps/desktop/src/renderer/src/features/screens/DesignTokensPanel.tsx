import type {
  DesignTokenDeclaration,
  DesignTokenEntry,
  DesignTokenKind,
  DesignTokensPayload
} from '@nexgraph/contracts/m5-extensions'
import { useMemo, useState } from 'react'
import { tr } from '../../i18n/strings'
import { formatNumber } from '../../shared/lib/locale'
import { type Message, msgText } from '../../shared/lib/messages'
import { CanvasState } from '../../shared/ui/CanvasState'
import { breakablePath, ConfidenceBadge } from '../../shared/ui/ViewShell'

export type DesignTokenGroupId = 'color' | 'spacing' | 'typography' | 'radius' | 'other'

export const DESIGN_TOKEN_GROUPS: readonly {
  id: DesignTokenGroupId
  label: string
}[] = [
  { id: 'color', label: 'Màu sắc (color)' },
  { id: 'spacing', label: 'Khoảng cách (spacing)' },
  { id: 'typography', label: 'Kiểu chữ (typography)' },
  { id: 'radius', label: 'Bo góc (radius)' },
  { id: 'other', label: 'Khác (other)' }
]

const HEX_COLOR_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{4}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/
const RGB_COMMA_RE =
  /^rgba?\(\s*(\d{1,3}%?)\s*,\s*(\d{1,3}%?)\s*,\s*(\d{1,3}%?)(?:\s*,\s*(0|1|0?\.\d+|\d{1,3}%))?\s*\)$/i
const RGB_SPACE_RE =
  /^rgba?\(\s*(\d{1,3}%?)\s+(\d{1,3}%?)\s+(\d{1,3}%?)(?:\s*\/\s*(0|1|0?\.\d+|\d{1,3}%))?\s*\)$/i
const HSL_COMMA_RE =
  /^hsla?\(\s*(-?\d{1,3}(?:\.\d+)?)(?:deg)?\s*,\s*(\d{1,3}(?:\.\d+)?)%\s*,\s*(\d{1,3}(?:\.\d+)?)%(?:\s*,\s*(0|1|0?\.\d+|\d{1,3}%))?\s*\)$/i
const HSL_SPACE_RE =
  /^hsla?\(\s*(-?\d{1,3}(?:\.\d+)?)(?:deg)?\s+(\d{1,3}(?:\.\d+)?)%\s+(\d{1,3}(?:\.\d+)?)%(?:\s*\/\s*(0|1|0?\.\d+|\d{1,3}%))?\s*\)$/i
const SAFE_LENGTH_RE = /^(\d{1,4}(?:\.\d{1,4})?)(px|rem|em)$/i

function isValidRgbChannel(token: string): boolean {
  if (token.endsWith('%')) {
    const n = Number(token.slice(0, -1))
    return Number.isFinite(n) && n >= 0 && n <= 100
  }
  const n = Number(token)
  return Number.isInteger(n) && n >= 0 && n <= 255
}

function isValidAlpha(token: string | undefined): boolean {
  if (token === undefined) return true
  if (token.endsWith('%')) {
    const n = Number(token.slice(0, -1))
    return Number.isFinite(n) && n >= 0 && n <= 100
  }
  const n = Number(token)
  return Number.isFinite(n) && n >= 0 && n <= 1
}

function normalizeHue(raw: string): number | null {
  const n = Number(raw)
  if (!Number.isFinite(n)) return null
  const mod = ((n % 360) + 360) % 360
  return Math.round(mod * 100) / 100
}

function isValidPct(raw: string): boolean {
  const n = Number(raw)
  return Number.isFinite(n) && n >= 0 && n <= 100
}

/**
 * Kiểm tra chặt chẽ giá trị màu theo whitelist hex/rgb/hsl và chuẩn hoá lại từ thành phần đã phân tích.
 * Tuyệt đối từ chối chuỗi CSS thô chứa `var(...)`, `url(...)`, `expression(...)`, `;`, `{}` để không bao giờ tiêm CSS vào DOM.
 */
export function sanitizeSafeCssColor(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 64) return null
  if (/[;{}()\\'"`]/.test(trimmed) && !/^(?:rgba?|hsla?)\([^()]*\)$/i.test(trimmed)) {
    return null
  }
  if (HEX_COLOR_RE.test(trimmed)) {
    return trimmed.toLowerCase()
  }

  const rgbMatch = RGB_COMMA_RE.exec(trimmed) ?? RGB_SPACE_RE.exec(trimmed)
  if (rgbMatch) {
    const [, r, g, b, a] = rgbMatch
    if (!isValidRgbChannel(r) || !isValidRgbChannel(g) || !isValidRgbChannel(b) || !isValidAlpha(a)) {
      return null
    }
    return a !== undefined ? `rgba(${r}, ${g}, ${b}, ${a})` : `rgb(${r}, ${g}, ${b})`
  }

  const hslMatch = HSL_COMMA_RE.exec(trimmed) ?? HSL_SPACE_RE.exec(trimmed)
  if (hslMatch) {
    const [, hRaw, sRaw, lRaw, a] = hslMatch
    const h = normalizeHue(hRaw)
    if (h === null || !isValidPct(sRaw) || !isValidPct(lRaw) || !isValidAlpha(a)) {
      return null
    }
    return a !== undefined ? `hsla(${h}, ${sRaw}%, ${lRaw}%, ${a})` : `hsl(${h}, ${sRaw}%, ${lRaw}%)`
  }

  return null
}

/** Phân tích độ dài số học an toàn (px/rem/em) thành số px giới hạn để vẽ minh hoạ không tiêm chuỗi CSS. */
export function parseSafePreviewPx(raw: string | null | undefined): number | null {
  if (typeof raw !== 'string') return null
  const trimmed = raw.trim()
  if (!trimmed || trimmed.length > 24) return null
  const m = SAFE_LENGTH_RE.exec(trimmed)
  if (!m) return null
  const num = Number(m[1])
  if (!Number.isFinite(num) || num < 0) return null
  const unit = m[2].toLowerCase()
  const px = unit === 'px' ? num : num * 16
  if (px > 512) return null
  return px
}

export function resolveTokenGroup(kind: DesignTokenKind | string): DesignTokenGroupId {
  if (kind === 'color') return 'color'
  if (kind === 'spacing') return 'spacing'
  if (kind === 'font_size' || kind === 'typography') return 'typography'
  if (kind === 'radius') return 'radius'
  return 'other'
}

function groupLabel(groupId: DesignTokenGroupId): string {
  const found = DESIGN_TOKEN_GROUPS.find((g) => g.id === groupId)
  return found ? tr(found.label) : groupId
}

function pickTokenPreviewCandidate(token: DesignTokenEntry): string | null {
  if (token.safe_preview_value) return token.safe_preview_value
  for (const decl of token.declarations) {
    if (decl.cycle_detected) continue
    if (decl.resolved_value) return decl.resolved_value
  }
  for (const decl of token.declarations) {
    if (!decl.cycle_detected && decl.raw_value) return decl.raw_value
  }
  return null
}

function declarationDisplayValue(decl: DesignTokenDeclaration): string {
  if (decl.resolved_value && decl.resolved_value !== decl.raw_value) {
    return `${decl.raw_value} → ${decl.resolved_value}`
  }
  return decl.raw_value
}

function formatDeclKey(tokenName: string, decl: DesignTokenDeclaration, counts: Map<string, number>): string {
  const base = `${tokenName}:decl:${decl.file}:${decl.line}:${decl.scope_selector}`
  const seen = counts.get(base) ?? 0
  counts.set(base, seen + 1)
  return seen === 0 ? base : `${base}#${seen}`
}

function formatUsageKey(
  tokenName: string,
  usage: { file: string; line: number; component?: string | null },
  counts: Map<string, number>
): string {
  const base = `${tokenName}:usage:${usage.file}:${usage.line}:${usage.component ?? ''}`
  const seen = counts.get(base) ?? 0
  counts.set(base, seen + 1)
  return seen === 0 ? base : `${base}#${seen}`
}

export interface DesignTokensPanelProps {
  data?: DesignTokensPayload | null
  loading?: boolean
  error?: string | Message | null
  onRetry?: () => void
  onOpenCode: (file: string, line?: number, endLine?: number) => void
  /** Đồng bộ từ khoá tìm kiếm từ toolbar cha khi nhúng trong ScreensView. */
  searchQuery?: string
  /** Ẩn ô tìm kiếm nội bộ khi toolbar cha đã cung cấp ô tìm kiếm. */
  hideSearch?: boolean
}

const DEFAULT_VISIBLE_USAGES = 8

export function DesignTokensPanel({
  data,
  loading = false,
  error = null,
  onRetry,
  onOpenCode,
  searchQuery,
  hideSearch = false
}: DesignTokensPanelProps) {
  const [groupFilter, setGroupFilter] = useState<'ALL' | DesignTokenGroupId>('ALL')
  const [scopeFilter, setScopeFilter] = useState<string>('ALL')
  const [onlyIssuesOrOverrides, setOnlyIssuesOrOverrides] = useState(false)
  const [localQuery, setLocalQuery] = useState('')
  const [expandedUsages, setExpandedUsages] = useState<Set<string>>(() => new Set())

  const effectiveQuery = (searchQuery ?? localQuery).trim().toLowerCase()
  const tokens = data?.tokens ?? []
  const cyclesStopped = data?.cycles_stopped ?? 0
  const externalImportsBlocked = data?.external_imports_blocked ?? 0
  const truncated = data?.truncated ?? false

  const scopes = useMemo(() => {
    const set = new Set<string>()
    for (const tok of tokens) {
      for (const s of tok.overridden_in_scopes) {
        if (s) set.add(s)
      }
      for (const d of tok.declarations) {
        if (d.scope_selector) set.add(d.scope_selector)
      }
    }
    return [...set].sort((a, b) => a.localeCompare(b))
  }, [tokens])

  const groupCounts = useMemo(() => {
    const counts: Record<DesignTokenGroupId, number> = {
      color: 0,
      spacing: 0,
      typography: 0,
      radius: 0,
      other: 0
    }
    for (const tok of tokens) {
      counts[resolveTokenGroup(tok.kind)] += 1
    }
    return counts
  }, [tokens])

  const stats = useMemo(() => {
    let overriddenCount = 0
    let cycleTokenCount = 0
    let overrideOrCycleCount = 0
    let usageCount = 0
    for (const tok of tokens) {
      const hasCycle = tok.declarations.some((d) => d.cycle_detected)
      const hasOverride = tok.overridden_in_scopes.length > 1 || tok.declarations.length > 1
      if (hasCycle) cycleTokenCount += 1
      if (hasOverride) overriddenCount += 1
      if (hasCycle || hasOverride) overrideOrCycleCount += 1
      usageCount += tok.usages.length
    }
    return { overriddenCount, cycleTokenCount, overrideOrCycleCount, usageCount }
  }, [tokens])

  const filteredTokens = useMemo(() => {
    return tokens.filter((tok) => {
      const group = resolveTokenGroup(tok.kind)
      if (groupFilter !== 'ALL' && group !== groupFilter) return false
      if (scopeFilter !== 'ALL') {
        const hasScope =
          tok.overridden_in_scopes.includes(scopeFilter) ||
          tok.declarations.some((d) => d.scope_selector === scopeFilter)
        if (!hasScope) return false
      }
      if (onlyIssuesOrOverrides) {
        const hasCycle = tok.declarations.some((d) => d.cycle_detected)
        const hasOverride = tok.overridden_in_scopes.length > 1 || tok.declarations.length > 1
        if (!hasCycle && !hasOverride) return false
      }
      if (!effectiveQuery) return true
      const hay = [
        tok.name,
        tok.kind,
        group,
        tok.safe_preview_value ?? '',
        ...tok.overridden_in_scopes,
        ...tok.declarations.flatMap((d) => [
          d.scope_selector,
          d.raw_value,
          d.resolved_value ?? '',
          d.file,
          d.cycle_reason ?? ''
        ]),
        ...tok.usages.flatMap((u) => [u.file, u.component ?? ''])
      ]
      return hay.some((item) => item.toLowerCase().includes(effectiveQuery))
    })
  }, [tokens, groupFilter, scopeFilter, onlyIssuesOrOverrides, effectiveQuery])

  const groupedSections = useMemo(() => {
    const map = new Map<DesignTokenGroupId, DesignTokenEntry[]>()
    for (const g of DESIGN_TOKEN_GROUPS) {
      map.set(g.id, [])
    }
    for (const tok of filteredTokens) {
      const gid = resolveTokenGroup(tok.kind)
      map.get(gid)?.push(tok)
    }
    return DESIGN_TOKEN_GROUPS.map((g) => ({
      id: g.id,
      label: tr(g.label),
      items: map.get(g.id) ?? []
    })).filter((sec) => sec.items.length > 0)
  }, [filteredTokens])

  const toggleUsageExpand = (tokenKey: string) => {
    setExpandedUsages((prev) => {
      const next = new Set(prev)
      if (next.has(tokenKey)) next.delete(tokenKey)
      else next.add(tokenKey)
      return next
    })
  }

  if (loading) {
    return <CanvasState kind="loading" message={tr('Đang phân tích Design Tokens và phạm vi ghi đè…')} />
  }

  const errorBanner = error ? (
    <div
      className="screens-notice is-error"
      role="alert"
      style={{
        display: 'flex',
        flexWrap: 'wrap',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: 8
      }}
    >
      <span>{typeof error === 'string' ? error : msgText(error)}</span>
      {onRetry && (
        <button type="button" className="screens-pill" onClick={onRetry}>
          {tr('Thử lại')}
        </button>
      )}
    </div>
  ) : null

  if (errorBanner && tokens.length === 0) {
    return <div className="screens-root">{errorBanner}</div>
  }

  const hasCycleWarning = cyclesStopped > 0 || stats.cycleTokenCount > 0
  const hasBlockedImports = externalImportsBlocked > 0

  return (
    <div className="screens-root" data-testid="design-tokens-panel">
      {errorBanner}

      {hasCycleWarning && (
        <div
          role="status"
          aria-label={tr('Cảnh báo vòng lặp alias')}
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 8,
            padding: '8px 11px',
            border: '1px solid color-mix(in srgb, var(--amber) 50%, var(--color-border))',
            borderRadius: 8,
            background: 'var(--amber-soft)',
            color: 'var(--amber)',
            fontSize: 12
          }}
        >
          <strong>{tr('Phát hiện vòng lặp alias:')}</strong>
          <span>
            {tr('Đã dừng an toàn {n} vòng lặp tham chiếu (var() / alias) để tránh đệ quy vô hạn.', {
              n: formatNumber(Math.max(cyclesStopped, stats.cycleTokenCount))
            })}
          </span>
        </div>
      )}

      {hasBlockedImports && (
        <div
          role="status"
          aria-label={tr('Cảnh báo chặn @import ngoài')}
          style={{
            display: 'flex',
            flexWrap: 'wrap',
            alignItems: 'center',
            gap: 8,
            padding: '8px 11px',
            border: '1px solid color-mix(in srgb, var(--color-error-red) 45%, var(--color-border))',
            borderRadius: 8,
            background: 'var(--error-soft)',
            color: 'var(--color-error-red)',
            fontSize: 12
          }}
        >
          <strong>{tr('Đã chặn @import ngoài:')}</strong>
          <span>
            {tr('{n} lệnh @import trỏ ra URL ngoài đã bị chặn (chỉ phân tích tĩnh, không tải tài nguyên ngoài).', {
              n: formatNumber(externalImportsBlocked)
            })}
          </span>
        </div>
      )}

      {truncated && (
        <p className="screens-notice" role="status">
          {tr('Danh sách Design Tokens đã được rút gọn theo giới hạn an toàn.')}
        </p>
      )}

      {tokens.length === 0 ? (
        <p className="screens-empty-sub">
          {tr('Chưa phát hiện Design Token (CSS custom properties, ThemeData hoặc token giao diện) trong dự án.')}
        </p>
      ) : (
        <>
          <div
            style={{
              display: 'flex',
              flexWrap: 'wrap',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
              padding: '8px 10px',
              border: '1px solid var(--color-border)',
              borderRadius: 8,
              background: 'var(--panel)'
            }}
          >
            <div className="screens-subtabs" role="tablist" aria-label={tr('Lọc nhóm Design Tokens')}>
              <button
                type="button"
                role="tab"
                aria-selected={groupFilter === 'ALL'}
                className="screens-subtab"
                onClick={() => setGroupFilter('ALL')}
              >
                <span>{tr('Tất cả')}</span>
                <span className="screens-subtab-count">{tokens.length}</span>
              </button>
              {DESIGN_TOKEN_GROUPS.map((g) => (
                <button
                  key={g.id}
                  type="button"
                  role="tab"
                  aria-selected={groupFilter === g.id}
                  className="screens-subtab"
                  onClick={() => setGroupFilter(g.id)}
                >
                  <span>{tr(g.label)}</span>
                  <span className="screens-subtab-count">{groupCounts[g.id]}</span>
                </button>
              ))}
            </div>

            <div className="screens-chips" style={{ alignItems: 'center' }}>
              {scopes.length > 1 && (
                <select
                  className="screens-select"
                  aria-label={tr('Lọc theo phạm vi selector')}
                  value={scopeFilter}
                  onChange={(e) => setScopeFilter(e.target.value)}
                >
                  <option value="ALL">{tr('Mọi phạm vi ({n})', { n: scopes.length })}</option>
                  {scopes.map((sc) => (
                    <option key={sc} value={sc}>
                      {sc}
                    </option>
                  ))}
                </select>
              )}

              <button
                type="button"
                className="screens-pill"
                aria-pressed={onlyIssuesOrOverrides}
                onClick={() => setOnlyIssuesOrOverrides((v) => !v)}
              >
                {tr('Ghi đè & Vòng lặp ({n})', {
                  n: formatNumber(stats.overrideOrCycleCount)
                })}
              </button>

              {!hideSearch && (
                <input
                  type="search"
                  className="screens-search"
                  aria-label={tr('Tìm Design Token, phạm vi hoặc tệp')}
                  placeholder={tr('Tìm token, giá trị, scope, component…')}
                  value={localQuery}
                  onChange={(e) => setLocalQuery(e.target.value)}
                />
              )}
            </div>
          </div>

          <div className="screens-chips" style={{ alignItems: 'center' }}>
            <span className="screens-chip">
              {tr('{n} token hiển thị', { n: formatNumber(filteredTokens.length) })}
            </span>
            <span className="screens-chip is-param">
              {tr('{n} token có ghi đè / nhiều phạm vi', { n: formatNumber(stats.overriddenCount) })}
            </span>
            <span className="screens-chip is-state">
              {tr('{n} vị trí sử dụng trong UI', { n: formatNumber(stats.usageCount) })}
            </span>
          </div>

          {groupedSections.length === 0 ? (
            <p className="screens-empty-sub">{tr('Không có Design Token nào khớp bộ lọc hiện tại.')}</p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 16, minWidth: 0 }}>
              {groupedSections.map((section) => (
                <section
                  key={section.id}
                  aria-label={section.label}
                  style={{ display: 'flex', flexDirection: 'column', gap: 10, minWidth: 0 }}
                >
                  <header
                    style={{
                      display: 'flex',
                      alignItems: 'center',
                      justifyContent: 'space-between',
                      gap: 8,
                      paddingBottom: 4,
                      borderBottom: '1px solid var(--color-border)'
                    }}
                  >
                    <h3 className="screens-section-title">{section.label}</h3>
                    <span className="screens-subtab-count">{section.items.length}</span>
                  </header>

                  <div
                    style={{
                      display: 'grid',
                      gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 360px), 1fr))',
                      gap: 12,
                      minWidth: 0
                    }}
                  >
                    {(() => {
                      const tokKeyCounts = new Map<string, number>()
                      return section.items.map((tok) => {
                      const groupId = resolveTokenGroup(tok.kind)
                      const previewCandidate = pickTokenPreviewCandidate(tok)
                      const safeColor = groupId === 'color' ? sanitizeSafeCssColor(previewCandidate) : null
                      const safePx = groupId !== 'color' ? parseSafePreviewPx(previewCandidate) : null
                      const hasCycle = tok.declarations.some((d) => d.cycle_detected)
                      const isOverridden =
                        tok.overridden_in_scopes.length > 1 || tok.declarations.length > 1
                      const uniqueScopes = [...new Set(tok.overridden_in_scopes)]
                      const baseTokKey = `${section.id}:${tok.name}:${tok.declarations[0]?.file ?? ''}:${tok.declarations[0]?.line ?? 0}`
                      const tokSeen = tokKeyCounts.get(baseTokKey) ?? 0
                      tokKeyCounts.set(baseTokKey, tokSeen + 1)
                      const tokKey = tokSeen === 0 ? baseTokKey : `${baseTokKey}#${tokSeen}`
                      const declCounts = new Map<string, number>()
                      const usageCounts = new Map<string, number>()
                      const showAllUsages = expandedUsages.has(tokKey)
                      const visibleUsages = showAllUsages
                        ? tok.usages
                        : tok.usages.slice(0, DEFAULT_VISIBLE_USAGES)
                      const hiddenUsagesCount = Math.max(0, tok.usages.length - visibleUsages.length)

                      return (
                        <article
                          key={tokKey}
                          className="screens-card"
                          aria-label={tok.name}
                        >
                          <div className="screens-card-head">
                            <div style={{ display: 'flex', alignItems: 'center', gap: 10, minWidth: 0, flex: 1 }}>
                              {groupId === 'color' && (
                                safeColor ? (
                                  <span
                                    data-testid="token-color-swatch"
                                    aria-label={tr('Mẫu màu {color}', { color: safeColor })}
                                    title={safeColor}
                                    style={{
                                      width: 26,
                                      height: 26,
                                      borderRadius: 6,
                                      border: '1px solid var(--color-border)',
                                      backgroundColor: safeColor,
                                      flexShrink: 0
                                    }}
                                  />
                                ) : (
                                  <span
                                    data-testid="token-color-swatch-blocked"
                                    aria-label={tr('Không thể xem trước màu an toàn')}
                                    title={tr('Giá trị chưa phân giải hoặc không thuộc định dạng hex/rgb/hsl an toàn')}
                                    style={{
                                      display: 'inline-flex',
                                      alignItems: 'center',
                                      justifyContent: 'center',
                                      width: 26,
                                      height: 26,
                                      borderRadius: 6,
                                      border: '1px dashed var(--color-border)',
                                      background: 'var(--panel)',
                                      color: 'var(--color-muted)',
                                      fontFamily: 'var(--font-mono)',
                                      fontSize: 11,
                                      flexShrink: 0
                                    }}
                                  >
                                    ?
                                  </span>
                                )
                              )}

                              {groupId === 'spacing' && safePx !== null && (
                                <span
                                  aria-hidden="true"
                                  title={`${safePx}px`}
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    width: 40,
                                    height: 18,
                                    padding: 2,
                                    borderRadius: 4,
                                    border: '1px solid var(--color-border)',
                                    background: 'var(--panel)',
                                    flexShrink: 0
                                  }}
                                >
                                  <span
                                    style={{
                                      display: 'block',
                                      height: 8,
                                      width: Math.max(2, Math.min(34, Math.round(safePx))),
                                      borderRadius: 2,
                                      background: 'var(--blue)'
                                    }}
                                  />
                                </span>
                              )}

                              {groupId === 'radius' && safePx !== null && (
                                <span
                                  aria-hidden="true"
                                  title={`${safePx}px`}
                                  style={{
                                    width: 24,
                                    height: 24,
                                    border: '2px solid var(--blue)',
                                    background: 'var(--accent-soft)',
                                    borderRadius: Math.max(0, Math.min(12, Math.round(safePx))),
                                    flexShrink: 0
                                  }}
                                />
                              )}

                              {groupId === 'typography' && safePx !== null && (
                                <span
                                  aria-hidden="true"
                                  title={`${safePx}px`}
                                  style={{
                                    display: 'inline-flex',
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                    minWidth: 28,
                                    height: 26,
                                    padding: '0 4px',
                                    borderRadius: 5,
                                    border: '1px solid var(--color-border)',
                                    background: 'var(--panel)',
                                    color: 'var(--color-text)',
                                    fontWeight: 700,
                                    fontSize: Math.max(11, Math.min(20, Math.round(safePx))),
                                    flexShrink: 0
                                  }}
                                >
                                  Aa
                                </span>
                              )}

                              <div className="screens-card-title-wrap">
                                <strong
                                  style={{
                                    fontFamily: 'var(--font-mono)',
                                    fontSize: 13,
                                    color: 'var(--color-text)',
                                    overflowWrap: 'anywhere'
                                  }}
                                >
                                  {tok.name}
                                </strong>
                                <div className="screens-chips">
                                  <span className="screens-chip">{groupLabel(groupId)}</span>
                                  {previewCandidate && (
                                    <span className="screens-chip is-route">{previewCandidate}</span>
                                  )}
                                  {isOverridden && (
                                    <span className="screens-chip is-param">
                                      {tr('Ghi đè ({n} phạm vi)', {
                                        n: Math.max(tok.overridden_in_scopes.length, tok.declarations.length)
                                      })}
                                    </span>
                                  )}
                                  {hasCycle && (
                                    <span
                                      className="screens-chip"
                                      style={{
                                        borderColor: 'color-mix(in srgb, var(--color-error-red) 50%, var(--color-border))',
                                        background: 'var(--error-soft)',
                                        color: 'var(--color-error-red)'
                                      }}
                                    >
                                      {tr('Vòng lặp alias')}
                                    </span>
                                  )}
                                </div>
                              </div>
                            </div>
                          </div>

                          {uniqueScopes.length > 0 && (
                            <div className="screens-card-meta-row">
                              <span className="screens-card-label">{tr('Phạm vi xuất hiện')}</span>
                              <div className="screens-chips">
                                {uniqueScopes.map((sc) => (
                                  <span key={`${tokKey}:scope:${sc}`} className="screens-chip is-state">
                                    {sc}
                                  </span>
                                ))}
                              </div>
                            </div>
                          )}

                          <div className="screens-card-meta-row">
                            <span className="screens-card-label">
                              {tr('Khai báo theo phạm vi ({n})', { n: tok.declarations.length })}
                            </span>
                            {tok.declarations.length === 0 ? (
                              <span className="screens-muted">{tr('Chưa có khai báo tĩnh.')}</span>
                            ) : (
                              <ul
                                style={{
                                  display: 'flex',
                                  flexDirection: 'column',
                                  gap: 6,
                                  margin: 0,
                                  padding: 0,
                                  listStyle: 'none'
                                }}
                              >
                                {tok.declarations.map((decl) => {
                                  const dKey = formatDeclKey(tokKey, decl, declCounts)
                                  const declColor =
                                    groupId === 'color'
                                      ? sanitizeSafeCssColor(decl.resolved_value ?? decl.raw_value)
                                      : null
                                  return (
                                    <li
                                      key={dKey}
                                      style={{
                                        display: 'flex',
                                        flexDirection: 'column',
                                        gap: 4,
                                        padding: '6px 8px',
                                        borderRadius: 6,
                                        border: '1px solid var(--color-border)',
                                        background: 'var(--panel)'
                                      }}
                                    >
                                      <div
                                        style={{
                                          display: 'flex',
                                          flexWrap: 'wrap',
                                          alignItems: 'center',
                                          justifyContent: 'space-between',
                                          gap: 6
                                        }}
                                      >
                                        <div className="screens-chips" style={{ alignItems: 'center' }}>
                                          {declColor && (
                                            <span
                                              aria-hidden="true"
                                              style={{
                                                width: 12,
                                                height: 12,
                                                borderRadius: 3,
                                                border: '1px solid var(--color-border)',
                                                backgroundColor: declColor,
                                                flexShrink: 0
                                              }}
                                            />
                                          )}
                                          <span className="screens-chip is-state">{decl.scope_selector}</span>
                                          <span
                                            style={{
                                              fontFamily: 'var(--font-mono)',
                                              fontSize: 11.5,
                                              color: 'var(--color-text)',
                                              overflowWrap: 'anywhere'
                                            }}
                                          >
                                            {declarationDisplayValue(decl)}
                                          </span>
                                          {decl.is_alias && (
                                            <span className="screens-chip is-param">alias</span>
                                          )}
                                        </div>
                                        <ConfidenceBadge confidence={decl.confidence} />
                                      </div>

                                      {decl.cycle_detected && (
                                        <div
                                          style={{
                                            fontSize: 11,
                                            color: 'var(--color-error-red)'
                                          }}
                                        >
                                          {decl.cycle_reason
                                            ? tr('Dừng vòng lặp: {reason}', { reason: decl.cycle_reason })
                                            : tr('Phát hiện vòng tham chiếu alias — đã dừng giải.')}
                                        </div>
                                      )}

                                      <div>
                                        <button
                                          type="button"
                                          className="screens-link-btn"
                                          onClick={() => onOpenCode(decl.file, decl.line)}
                                        >
                                          {breakablePath(decl.file)}:{decl.line}
                                        </button>
                                      </div>
                                    </li>
                                  )
                                })}
                              </ul>
                            )}
                          </div>

                          <div className="screens-card-meta-row">
                            <span className="screens-card-label">
                              {tr('Màn hình & Component sử dụng ({n})', { n: tok.usages.length })}
                            </span>
                            {tok.usages.length === 0 ? (
                              <span className="screens-muted">{tr('Chưa phát hiện nơi sử dụng trực tiếp.')}</span>
                            ) : (
                              <>
                                <div className="screens-chips">
                                  {visibleUsages.map((usage) => (
                                    <span
                                      key={formatUsageKey(tokKey, usage, usageCounts)}
                                      className="screens-chip"
                                      style={{ display: 'inline-flex', alignItems: 'center', gap: 5 }}
                                    >
                                      {usage.component && <strong>{usage.component}</strong>}
                                      <button
                                        type="button"
                                        className="screens-link-btn"
                                        style={{ fontSize: 10.5 }}
                                        onClick={() => onOpenCode(usage.file, usage.line)}
                                      >
                                        {breakablePath(usage.file)}:{usage.line}
                                      </button>
                                    </span>
                                  ))}
                                </div>
                                {tok.usages.length > DEFAULT_VISIBLE_USAGES && (
                                  <div>
                                    <button
                                      type="button"
                                      className="screens-pill"
                                      onClick={() => toggleUsageExpand(tokKey)}
                                    >
                                      {showAllUsages
                                        ? tr('Thu gọn danh sách dùng')
                                        : tr('Xem thêm {n} vị trí', { n: hiddenUsagesCount })}
                                    </button>
                                  </div>
                                )}
                              </>
                            )}
                          </div>
                        </article>
                      )
                      })
                    })()}
                  </div>
                </section>
              ))}
            </div>
          )}
        </>
      )}
    </div>
  )
}
