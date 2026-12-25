import type { Changes, RiskLevel } from '@nexgraph/contracts/graph-types'

export interface FileRiskSummary {
  path: string
  dir: string
  level: RiskLevel
  changedSymbols: number
  testGaps: number
  deltaIssues: number
}

export interface DirectoryRiskGroup {
  dir: string
  files: FileRiskSummary[]
  maxLevel: RiskLevel
}

export interface TestPathEntry {
  test_id: string
  evidence_type: 'direct' | 'via_caller' | 'import_only' | 'text_match'
  confidence?: string
  via_caller?: string | null
  hops?: number
  secondary_paths?: {
    evidence_type: string
    via_caller?: string | null
    hops?: number
  }[]
}

export type ExtendedChanges = Changes & {
  test_paths?: TestPathEntry[]
  test_status?: 'linked_tests' | 'no_linked_tests' | 'insufficient_test_index'
}

const LEVEL_RANK: Record<RiskLevel, number> = {
  CRITICAL: 4,
  HIGH: 3,
  MEDIUM: 2,
  LOW: 1
}

export function maxRiskLevel(a: RiskLevel, b: RiskLevel): RiskLevel {
  return LEVEL_RANK[a] >= LEVEL_RANK[b] ? a : b
}

export function computeFileRisk(path: string, status: string, changes: Changes): FileRiskSummary {
  const dir = path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.'
  const changedSymbols = changes.changed_nodes.filter((n) => n.file === path).length
  const testGaps = changes.test_gaps.filter((n) => n.file === path).length
  const d = changes.structural_delta
  let deltaIssues = 0
  if (d) {
    deltaIssues += d.dangling_callers.filter((c) => c.target_file === path || c.caller_file === path).length
    deltaIssues += d.dangling_importers.filter((c) => c.target_file === path || c.importer_file === path).length
    deltaIssues += d.signature_changes.filter((c) => c.file === path).length
    deltaIssues += d.parse_errors.filter((c) => c.file === path).length
    deltaIssues += d.new_import_cycles.filter((c) => c.files.includes(path)).length
  }

  let level: RiskLevel = 'LOW'
  if (
    deltaIssues >= 3
    || (changedSymbols >= 5 && testGaps >= 2)
    || (changes.risk_summary?.level === 'CRITICAL' && changedSymbols > 0)
  ) {
    level = 'CRITICAL'
  } else if (
    deltaIssues >= 1
    || testGaps >= 2
    || (changes.risk_summary?.level === 'HIGH' && changedSymbols > 0)
  ) {
    level = 'HIGH'
  } else if (
    changedSymbols >= 1
    || testGaps >= 1
    || status === 'D'
    || (changes.risk_summary?.level === 'MEDIUM' && changes.changed_files.length === 1)
  ) {
    level = 'MEDIUM'
  }

  return { path, dir, level, changedSymbols, testGaps, deltaIssues }
}

export function groupFilesByDirectoryRisk(changes: Changes): DirectoryRiskGroup[] {
  const byDir = new Map<string, FileRiskSummary[]>()
  for (const f of changes.changed_files) {
    const item = computeFileRisk(f.path, f.status, changes)
    const list = byDir.get(item.dir)
    if (list) list.push(item)
    else byDir.set(item.dir, [item])
  }
  return [...byDir.entries()]
    .map(([dir, files]) => ({
      dir,
      files,
      maxLevel: files.reduce<RiskLevel>((acc, item) => maxRiskLevel(acc, item.level), 'LOW')
    }))
    .sort((a, b) => LEVEL_RANK[b.maxLevel] - LEVEL_RANK[a.maxLevel] || a.dir.localeCompare(b.dir))
}
