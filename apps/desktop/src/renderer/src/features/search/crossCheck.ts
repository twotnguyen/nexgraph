import type { GraphNode, SearchHit } from '@nexgraph/contracts/graph-types'

export interface SearchExplainDetail {
  mode: string
  k?: number
  ranks: Record<string, number>
  contributions: Record<string, number>
  weights?: Record<string, number>
  rrf_score?: number
  reasons: string[]
  compound_boost?: number
  compound_reasons?: string[]
  hub_degree?: number
  hub_penalty?: number
  tie_breaker?: { rule: string; id: string }
  vector_enabled: boolean
}

export type ExplainedSearchHit = SearchHit & {
  explain?: SearchExplainDetail
}

export interface CrossCheckItem {
  file: string | null
  line: number | null
  text?: string
  key?: string
  enclosing?: string | { name?: string | null; kind?: string | null } | null
  alias?: string
  ref_name?: string
  status?: string
  caller_label?: string
  counts_as_caller?: boolean
  value_redacted?: boolean
}

export interface CrossCheckData {
  target: GraphNode
  graph_caller_count: number
  graph_calls: { caller?: GraphNode | null; file?: string | null; line?: number | null }[]
  text_only: CrossCheckItem[]
  aliases: CrossCheckItem[]
  unresolved: CrossCheckItem[]
  comments: CrossCheckItem[]
  strings: CrossCheckItem[]
  config: CrossCheckItem[]
  non_caller_count: number
}

const CONFIG_FILE_RE = /\.(?:json|ya?ml|toml|ini|cfg|conf|properties|env|tf|tfvars)$/i
const CONFIG_ASSIGN_RE = /^\s*(?:export\s+)?["']?([A-Za-z0-9_.-]+)["']?\s*(?::=|:|=)/
const SENSITIVE_KEY_RE = /(?:PASSWORD|PASSWD|PWD|PASSPHRASE|SECRET|TOKEN|CREDENTIALS?|APIKEY|PRIVATEKEY|ACCESSKEY|AUTHKEY|KEY)$/i
const NON_SECRET_KEY_RE = /^(?:PRIMARYKEY|FOREIGNKEY|SORTKEY|CACHEKEY|HASHKEY|INDEXKEY|ROWKEY|MAPKEY|PUBLICKEY|HOTKEY|NODEKEY|FIELDKEY|OBJECTKEY|JOINKEY|ROUTINGKEY)$/i

function isSensitiveConfigKey(key: string): boolean {
  const compact = key.replace(/[^A-Za-z0-9]/g, '').toUpperCase()
  if (!compact || NON_SECRET_KEY_RE.test(compact)) return false
  return SENSITIVE_KEY_RE.test(compact)
}

function classifyFallbackText(lineText: string, token: string): 'comment' | 'string' | 'code' {
  const trimmed = lineText.trimStart()
  if (
    trimmed.startsWith('#') ||
    trimmed.startsWith('//') ||
    trimmed.startsWith('/*') ||
    trimmed.startsWith('*') ||
    trimmed.startsWith('--') ||
    trimmed.startsWith('<!--')
  ) {
    return 'comment'
  }
  const idx = lineText.indexOf(token)
  if (idx >= 0) {
    const prefix = lineText.slice(0, idx)
    const sq = (prefix.match(/'/g) ?? []).length
    const dq = (prefix.match(/"/g) ?? []).length
    const bq = (prefix.match(/`/g) ?? []).length
    if (sq % 2 === 1 || dq % 2 === 1 || bq % 2 === 1) return 'string'
  }
  return 'code'
}

function normalizeEnclosing(value: string | { name?: string | null } | null | undefined): string | null {
  if (!value) return null
  if (typeof value === 'string') return value
  return typeof value.name === 'string' && value.name ? value.name : null
}

export async function fetchCrossCheck(projectId: string, node: GraphNode): Promise<CrossCheckData> {
  // Ưu tiên kênh `graph:callers` có `cross_check=true` (M2.2-int); chỉ dự phòng `neighbors` + `fileGrep` khi `callers` chưa định nghĩa.
  const callersFn = window.nexgraph.graph.callers
  if (typeof callersFn === 'function') {
    const callersRes = await callersFn(projectId, {
      node: node.id,
      depth: 1,
      limit: 200,
      crossCheck: true
    })
    const cc = callersRes?.cross_check as Partial<CrossCheckData> | null | undefined
    if (cc?.target && Array.isArray(cc.graph_calls)) {
      return cc as CrossCheckData
    }
    throw new Error('Phản hồi đối chiếu callers không hợp lệ')
  }

  const graphApi = window.nexgraph.graph as unknown as {
    neighbors: (pid: string, q: Record<string, unknown>) => Promise<{
      nodes: GraphNode[]
      edges: { id: number; source: string; target: string; type: string; evidence: { file: string | null; line: number } | null }[]
      cross_check?: CrossCheckData
    }>
    fileGrep?: (pid: string, opts: {
      pattern: string
      literal?: boolean
      caseSensitive?: boolean
      limit?: number
      enclosing?: boolean
    }) => Promise<{ matches: { file: string; line: number; text: string; enclosing?: string | { name?: string | null } | null }[] }>
  }

  const hood = await graphApi.neighbors(projectId, {
    node: node.id,
    types: ['CALLS'],
    direction: 'in',
    depth: 1,
    limit: 200,
    cross_check: true
  })

  if (hood.cross_check) {
    return hood.cross_check
  }

  const byId = new Map(hood.nodes.map((n) => [n.id, n]))
  const hasSelf = hood.edges.some((e) => e.source === node.id && e.target === node.id)
  const callerNodes = hood.nodes.filter((n) => n.id !== node.id || hasSelf)
  const graphCalls = hood.edges.map((e) => ({
    caller: byId.get(e.source) ?? null,
    file: e.evidence?.file ?? byId.get(e.source)?.file ?? null,
    line: e.evidence?.line ?? null
  }))
  const confirmedLocs = new Set(
    graphCalls
      .filter((c): c is { caller: GraphNode | null; file: string; line: number } => Boolean(c.file && c.line))
      .map((c) => `${c.file}:${c.line}`)
  )

  const bare = node.label.replace(/\(\)$/, '')
  const textOnly: CrossCheckItem[] = []
  const comments: CrossCheckItem[] = []
  const strings: CrossCheckItem[] = []
  const config: CrossCheckItem[] = []

  let matches: { file: string; line: number; text: string; enclosing?: string | null }[] = []
  if (graphApi.fileGrep && bare) {
    const escaped = bare.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    const grepRes = await graphApi.fileGrep(projectId, {
      pattern: `(?<![A-Za-z0-9_])${escaped}(?![A-Za-z0-9_])`,
      literal: false,
      caseSensitive: true,
      limit: 100,
      enclosing: true
    })
    matches = (grepRes.matches ?? []).map((m) => ({
      file: m.file,
      line: m.line,
      text: m.text,
      enclosing: normalizeEnclosing(m.enclosing)
    }))
  } else if (window.nexgraph.fs?.searchText && bare) {
    const textRes = await window.nexgraph.fs.searchText(projectId, {
      query: bare,
      wholeWord: true,
      caseSensitive: true
    })
    for (const fileItem of textRes.files ?? []) {
      for (const m of fileItem.matches ?? []) {
        matches.push({ file: fileItem.file, line: m.line, text: m.preview })
      }
    }
  }

  for (const hit of matches) {
    if (CONFIG_FILE_RE.test(hit.file)) {
      const m = CONFIG_ASSIGN_RE.exec(hit.text)
      if (m && !isSensitiveConfigKey(m[1])) {
        config.push({ file: hit.file, line: hit.line, key: m[1], value_redacted: true })
      }
      continue
    }
    const kind = classifyFallbackText(hit.text, bare)
    if (kind === 'comment') {
      comments.push({ file: hit.file, line: hit.line, text: hit.text.trim(), enclosing: hit.enclosing ?? null, counts_as_caller: false })
      continue
    }
    if (kind === 'string') {
      strings.push({ file: hit.file, line: hit.line, text: hit.text.trim(), enclosing: hit.enclosing ?? null, counts_as_caller: false })
      continue
    }
    if (node.file === hit.file && node.line_start === hit.line) continue
    if (confirmedLocs.has(`${hit.file}:${hit.line}`)) continue
    textOnly.push({ file: hit.file, line: hit.line, text: hit.text.trim(), enclosing: hit.enclosing ?? null })
  }

  return {
    target: node,
    graph_caller_count: callerNodes.length,
    graph_calls: graphCalls,
    text_only: textOnly,
    aliases: [],
    unresolved: [],
    comments,
    strings,
    config,
    non_caller_count: comments.length + strings.length
  }
}
