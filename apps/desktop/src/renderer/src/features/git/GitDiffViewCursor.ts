import type { GitHunk } from '@nexgraph/contracts/api'
import type { GraphNode, NodeImpact, TestsForResult } from '@nexgraph/contracts/graph-types'

export type DiffSide = 'left' | 'right'

export interface DiffCursor {
  file: string
  ref: string | null
  side: DiffSide
  line: number
}

export interface ParsedHunkRange {
  id: string
  header: string
  oldStart: number
  oldCount: number
  newStart: number
  newCount: number
}

export type TestEvidenceKind = 'direct' | 'via_caller' | 'import_only' | 'text_match'

export interface ClassifiedTestEvidence {
  node: GraphNode
  evidenceType: TestEvidenceKind
  viaCaller: string | null
  hops: number
}

export interface CursorImpactResolution {
  cursor: DiffCursor
  symbolLabel: string | null
  symbolNode: GraphNode | null
  impact: NodeImpact | null
  classifiedTests: ClassifiedTestEvidence[]
  testStatus: 'linked_tests' | 'no_linked_tests' | 'insufficient_test_index'
  missingBaseSnapshot: boolean
  sourceKind: 'snapshot' | 'graph_db' | 'missing'
}

const HUNK_HEADER_RE = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/

export function parseGitHunkRange(hunk: GitHunk): ParsedHunkRange {
  const m = HUNK_HEADER_RE.exec(hunk.header)
  if (!m) {
    return {
      id: hunk.id,
      header: hunk.header,
      oldStart: Math.max(1, hunk.oldStart || 1),
      oldCount: 1,
      newStart: Math.max(1, hunk.newStart || 1),
      newCount: 1
    }
  }
  return {
    id: hunk.id,
    header: hunk.header,
    oldStart: Math.max(1, Number(m[1])),
    oldCount: m[2] !== undefined ? Number(m[2]) : 1,
    newStart: Math.max(1, Number(m[3])),
    newCount: m[4] !== undefined ? Number(m[4]) : 1
  }
}

const DECL_PATTERNS = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\*?\s+([A-Za-z_$][\w$]*)\s*\(/,
  /^\s*(?:export\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:public|private|protected|internal|static|async|override|virtual|abstract|\s)*\s+([A-Za-z_]\w*)\s*\([^;]*$/,
  /^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/,
  /^\s*class\s+([A-Za-z_]\w*)/,
  /^\s*(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s+)?\(/
]

/** Trích tên symbol bao quanh dòng `line` (1-based) từ nội dung văn bản (dùng cho bản cũ `side: 'left'`). */
export function findSymbolLabelAtLine(text: string | undefined | null, line: number): string | null {
  if (!text || line < 1) return null
  const lines = text.split(/\r?\n/)
  const clamped = Math.min(line, lines.length)
  for (let i = clamped - 1; i >= 0; i--) {
    const raw = lines[i]
    for (const pat of DECL_PATTERNS) {
      const m = pat.exec(raw)
      if (m?.[1]) return m[1]
    }
  }
  return null
}

type ExtendedTestNode = GraphNode & {
  evidence_type?: string
  via_caller?: string | null
  hops?: number
}

export function classifyDiffCursorTests(
  testsResult: (TestsForResult & { status?: string }) | null,
  impact: NodeImpact | null,
  hasAnyIndexedTests: boolean
): {
  classifiedTests: ClassifiedTestEvidence[]
  testStatus: 'linked_tests' | 'no_linked_tests' | 'insufficient_test_index'
} {
  const rawTests: ExtendedTestNode[] = testsResult?.tests ?? impact?.tests ?? []
  const callers = new Set((impact?.impacted ?? []).filter((i) => i.hops >= 1).map((i) => i.node.id))

  const classifiedTests: ClassifiedTestEvidence[] = rawTests.map((t) => {
    const rawEv = t.evidence_type
    if (rawEv === 'direct' || rawEv === 'via_caller' || rawEv === 'import_only' || rawEv === 'text_match') {
      return {
        node: t,
        evidenceType: rawEv,
        viaCaller: t.via_caller ?? null,
        hops: t.hops ?? (rawEv === 'via_caller' ? 2 : 1)
      }
    }
    if (testsResult?.source === 'text_search') {
      return { node: t, evidenceType: 'text_match', viaCaller: null, hops: 1 }
    }
    if (t.kind === 'file' && t.match_line == null) {
      return { node: t, evidenceType: 'import_only', viaCaller: null, hops: 1 }
    }
    if (t.via_caller && callers.has(t.via_caller)) {
      return { node: t, evidenceType: 'via_caller', viaCaller: t.via_caller, hops: 2 }
    }
    return { node: t, evidenceType: 'direct', viaCaller: null, hops: 1 }
  })

  if (classifiedTests.length > 0) {
    return { classifiedTests, testStatus: 'linked_tests' }
  }
  if (testsResult?.status === 'insufficient_test_index' || !hasAnyIndexedTests) {
    return { classifiedTests: [], testStatus: 'insufficient_test_index' }
  }
  return { classifiedTests: [], testStatus: 'no_linked_tests' }
}
