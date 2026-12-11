// Hợp đồng JSON cho AI Upgrade Advisor: Health Score 4 trục, tín hiệu đồ thị và gợi ý nâng cấp 3 cấp độ (PR-4).
// Khớp chặt với `engine/src/nexgraph_engine/analysis/advisor/` và `interfaces/api/routes_advisor.py`.

import type { DbDiagnostic } from './db-types'
import type { ArchPattern } from './graph-types'

export type UpgradeTier = 1 | 2 | 3
export type UpgradePriority = 'P0' | 'P1' | 'P2'
export type UpgradeEffort = 'S' | 'M' | 'L'
export type UpgradeStatus = 'open' | 'done' | 'dismissed'
export type UpgradeSource = 'graph_rule' | 'ai_nex'
export type UpgradeCategory =
  | 'architecture'
  | 'modularity'
  | 'database'
  | 'testing'
  | 'performance'
  | 'security'

export interface UpgradeEvidence {
  label: string
  node_id?: string | null
  file?: string | null
  line?: number | null
  verified: boolean
}

export interface UpgradeSuggestion {
  id: string
  tier: UpgradeTier
  source: UpgradeSource
  category: UpgradeCategory
  priority: UpgradePriority
  effort: UpgradeEffort
  title: string
  problem: string
  recommendation: string
  steps: string[]
  expected_impact: string
  evidence: UpgradeEvidence[]
  status: UpgradeStatus
}

export interface AdvisorHealth {
  overall_score: number
  axes: {
    architecture: number
    modularity: number
    database: number | null
    testing: number
  }
  metrics: {
    god_nodes: number
    cycles: number
    isolated_nodes: number
    layer_violations: number
    test_gaps: number
    db_issues: number
  }
}

export interface AdvisorGodNodeSignal {
  node_id: string
  label: string
  kind: string
  file: string | null
  line: number | null
  degree: number
}

export interface AdvisorCycleSignal {
  files: string[]
  size: number
}

export interface AdvisorNodeRefSignal {
  node_id: string
  label: string
  kind: string
  file: string | null
  line: number | null
}

export interface AdvisorTestGapSignal extends AdvisorNodeRefSignal {
  reason: 'entrypoint' | 'central_node'
  entry_kind?: string | null
  degree?: number
}

export interface AdvisorHotspotSignal {
  node_id: string
  label: string
  kind: string
  file: string | null
  line_start: number
  line_end: number
  lines: number
}

export interface AdvisorDeepFlowSignal {
  flow_id: number
  name: string
  entry_node_id: string
  entry_kind: string
  depth: number
  steps: number
  files: number
  file: string | null
  line: number | null
}

export interface AdvisorParseErrorSignal {
  file: string
  kind: string
  detail: string | null
}

export interface AdvisorSurprisingSignal {
  source: string
  target: string
  source_files: string[]
  relation: string
  why: string
}

export interface AdvisorContextSummary {
  scope: string
  stats: {
    prod_files: number
    test_files: number
    symbols: number
    communities: number
    db_tables: number
    db_views: number
    db_foreign_keys: number
  }
  arch_pattern: {
    primary_id: string
    primary_name: string
    confidence: ArchPattern['confidence']
    frameworks: string[]
    secondary_tags: string[]
    violations_count: number
    layers: { id: string; label: string; role: string; files: number; symbols: number }[]
    violating_flows: ArchPattern['layer_flows']
  }
  health: AdvisorHealth
  top_god_nodes: AdvisorGodNodeSignal[]
  cycles: AdvisorCycleSignal[]
  isolated_sample: AdvisorNodeRefSignal[]
  test_gaps_sample: AdvisorTestGapSignal[]
  hotspots_sample: AdvisorHotspotSignal[]
  deep_flows_sample: AdvisorDeepFlowSignal[]
  surprising_connections: AdvisorSurprisingSignal[]
  parse_errors_sample: AdvisorParseErrorSignal[]
  db_summary: {
    status: 'ready' | 'empty' | 'needs_reindex'
    schemas: string[]
    tables_sample: {
      id: string
      full_name: string
      kind: 'table' | 'view' | 'collection'
      columns: number
      indexes: number
      has_cascade_in: boolean
      file: string | null
      line: number | null
    }[]
    diagnostics: {
      rule: DbDiagnostic['rule']
      severity: DbDiagnostic['severity']
      table_id: string
      title: string
      file: string | null
      line: number | null
    }[]
  } | null
}

export interface AdvisorSignalsPayload {
  project_id: string
  scope: string
  lang: 'vi' | 'en'
  index_commit: string | null
  indexed_at: number | null
  health: AdvisorHealth
  baseline_suggestions: UpgradeSuggestion[]
  signals: {
    arch_pattern: ArchPattern
    db_status: 'ready' | 'empty' | 'needs_reindex'
    db_stats: {
      tables: number
      views: number
      columns: number
      foreign_keys: number
      cascade_edges: number
      sources_detected: string[]
    }
    db_diagnostics: DbDiagnostic[]
    god_nodes: AdvisorGodNodeSignal[]
    surprising_connections: AdvisorSurprisingSignal[]
    cycles: { total: number; items: AdvisorCycleSignal[] }
    isolated: { total: number; items: AdvisorNodeRefSignal[] }
    ambiguous_edges: { total: number }
    parse_errors: { total: number; items: AdvisorParseErrorSignal[] }
    test_gaps: { total: number; items: AdvisorTestGapSignal[] }
    code_hotspots: {
      oversized: AdvisorHotspotSignal[]
      deep_flows: AdvisorDeepFlowSignal[]
    }
    communities: { id: string; label: string; size: number; cohesion: number }[]
  }
  context_summary: AdvisorContextSummary
}

export interface AdvisorReport {
  project_id: string
  scope: string
  index_commit: string | null
  indexed_at: number | null
  generated_at: number
  model_label: string | null
  stale_against_graph: boolean
  health: AdvisorHealth
  suggestions: UpgradeSuggestion[]
}

export interface AdvisorAnalyzeOptions {
  scope?: string
  lang?: 'vi' | 'en'
  force?: boolean
}
