import type { ComponentTreeNode, ScreensBundleData } from '@nexgraph/contracts/m3-screens'
import { tr } from '../../i18n/strings'
import { apiCallLabel, countComponents, escapeCsv, escapeMmd, escapeXml, navTriggerLabel, resolveNodeLoc, safeId, screenRouteText } from './screensModel'

/** Sinh mã Mermaid flowchart cho Storyboard & điều hướng màn hình. */
export function buildScreensMermaid(bundle: ScreensBundleData): string {
  const screens = bundle.storyboard?.screens ?? []
  const edges = bundle.storyboard?.edges ?? []
  const lines: string[] = ['flowchart LR']
  for (const s of screens) {
    const sid = safeId(s.id)
    const route = screenRouteText(s)
    const label = route ? `${s.name} (${route})` : s.name
    lines.push(`  ${sid}["${escapeMmd(label)}"]`)
  }
  for (const e of edges) {
    const src = safeId(e.source)
    const dst = safeId(e.target)
    const label = escapeMmd(navTriggerLabel(e.label || e.trigger))
    lines.push(`  ${src} -->|${label}| ${dst}`)
  }
  if (screens.length === 0) {
    lines.push('  empty["No screens detected"]')
  }
  return `${lines.join('\n')}\n`
}

/** Sinh tài liệu Markdown tổng hợp Màn hình, Component, State và Luồng người dùng. */
export function buildScreensMarkdown(bundle: ScreensBundleData): string {
  const screens = bundle.storyboard?.screens ?? []
  const edges = bundle.storyboard?.edges ?? []
  const components = bundle.components?.tree ?? []
  const stores = bundle.state?.stores ?? []
  const flows = bundle.state?.event_flows ?? []
  const journeys = bundle.journeys?.journeys ?? []

  const lines: string[] = [
    `# ${tr('Màn hình & Giao diện')}`,
    '',
    `- **${tr('Màn hình')}:** ${screens.length}`,
    `- **${tr('Chuyển màn hình')}:** ${edges.length}`,
    `- **${tr('Component / Widget')}:** ${bundle.components?.total_components ?? countComponents(components)}`,
    `- **${tr('State Store')}:** ${stores.length}`,
    `- **${tr('Luồng người dùng')}:** ${journeys.length}`,
    ''
  ]

  if (screens.length > 0) {
    lines.push(
      `## ${tr('Storyboard màn hình')}`,
      '',
      '| Màn hình | Route / Path | Framework | APIs | State | Vị trí |',
      '| --- | --- | --- | --- | --- | --- |'
    )
    for (const s of screens) {
      const apis = (s.apis_called ?? []).map(apiCallLabel).join(', ') || '—'
      const states = (s.states_used ?? []).join(', ') || '—'
      const loc = s.file ? `${s.file}:${s.line ?? 1}` : '—'
      lines.push(`| ${s.name} | \`${screenRouteText(s) || '—'}\` | ${s.framework ?? '—'} | ${apis} | ${states} | \`${loc}\` |`)
    }
    lines.push('')
  }

  if (stores.length > 0) {
    lines.push(`## ${tr('Quản lý trạng thái (State Management)')}`, '')
    for (const st of stores) {
      lines.push(`- **${st.name}** (${st.framework ?? st.kind ?? 'store'}): readers=${(st.readers ?? []).length}, writers=${(st.writers ?? []).length}`)
    }
    lines.push('')
  }

  if (flows.length > 0) {
    lines.push(`## ${tr('Chuỗi sự kiện UI')}`, '')
    for (const f of flows) {
      const parts = [f.trigger, f.handler, f.state_mutation || f.state_store, f.api_call, f.rerender_target].filter(Boolean)
      lines.push(`- ${parts.join(' → ')}`)
    }
    lines.push('')
  }

  if (journeys.length > 0) {
    lines.push(`## ${tr('Luồng người dùng')}`, '')
    for (const j of journeys) {
      const chain = j.steps.map((st) => `${st.kind}: ${st.label}`).join(' → ')
      lines.push(`- **${j.name}**: ${chain}`)
    }
    lines.push('')
  }

  return `${lines.join('\n')}\n`
}

/** Sinh CSV tổng hợp Màn hình, Component và State Store. */
export function buildScreensCsv(bundle: ScreensBundleData): string {
  const header = ['category', 'name', 'route_or_kind', 'framework_or_loc', 'connections', 'file', 'line']
  const rows: string[][] = []

  for (const s of bundle.storyboard?.screens ?? []) {
    rows.push([
      'screen',
      s.name,
      screenRouteText(s),
      s.framework ?? '',
      (s.apis_called ?? []).map(apiCallLabel).join('; '),
      s.file ?? '',
      String(s.line ?? '')
    ])
  }

  const walkComp = (nodes: readonly ComponentTreeNode[]) => {
    for (const n of nodes) {
      rows.push([
        'component',
        n.name,
        n.kind ?? 'component',
        String(resolveNodeLoc(n)),
        (n.props ?? []).join('; '),
        n.file ?? '',
        String(n.line ?? '')
      ])
      if (n.children?.length) walkComp(n.children)
    }
  }
  walkComp(bundle.components?.tree ?? [])

  for (const st of bundle.state?.stores ?? []) {
    rows.push([
      'state_store',
      st.name,
      st.kind ?? 'store',
      st.framework ?? '',
      `readers:${(st.readers ?? []).length};writers:${(st.writers ?? []).length}`,
      st.file ?? '',
      String(st.line ?? '')
    ])
  }

  return `${[header, ...rows].map((r) => r.map(escapeCsv).join(',')).join('\n')}\n`
}

/** Sinh SVG sơ đồ Storyboard hoặc Treemap đơn giản để xuất nhanh. */
export function buildScreensSvg(bundle: ScreensBundleData): string {
  const screens = (bundle.storyboard?.screens ?? []).slice(0, 12)
  if (screens.length > 0) {
    const cols = Math.min(3, screens.length)
    const rows = Math.ceil(screens.length / cols)
    const w = Math.max(480, cols * 240 + 40)
    const h = Math.max(180, rows * 110 + 70)
    const rects = screens
      .map((s, idx) => {
        const c = idx % cols
        const r = Math.floor(idx / cols)
        const x = 20 + c * 236
        const y = 56 + r * 102
        const route = screenRouteText(s) || '—'
        return `<g><rect x="${x}" y="${y}" width="216" height="84" rx="8" fill="#ffffff" stroke="#205eac" stroke-width="1.5"/><text x="${x + 12}" y="${y + 26}" font-size="13" font-weight="700" fill="#172536">${escapeXml(s.name)}</text><text x="${x + 12}" y="${y + 46}" font-family="monospace" font-size="11" fill="#205eac">${escapeXml(route)}</text><text x="${x + 12}" y="${y + 68}" font-size="10.5" fill="#506176">${(s.apis_called ?? []).length} API · ${(s.states_used ?? []).length} state</text></g>`
      })
      .join('')
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}" viewBox="0 0 ${w} ${h}"><rect width="100%" height="100%" fill="#f4f6f9"/><text x="20" y="34" font-size="16" font-weight="700" fill="#172536">Screens Storyboard (${bundle.storyboard?.screens.length ?? 0})</text>${rects}</svg>`
  }
  return '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="140" viewBox="0 0 480 140"><rect width="100%" height="100%" fill="#ffffff"/><text x="20" y="70" font-size="14" fill="#172536">NexGraph Screens View</text></svg>'
}

export function triggerDownload(filename: string, content: string, mime: string): void {
  if (typeof document === 'undefined' || typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return
  const blob = new Blob([content], { type: mime })
  const url = URL.createObjectURL(blob)
  const a = document.createElement('a')
  a.href = url
  a.download = filename
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}
