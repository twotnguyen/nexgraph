import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { AffectedHit, AffectedResult, CompatibilityStatus, GraphNode } from '@nexgraph/contracts/graph-types'
import { errorMsg } from '../../shared/lib/errorText'
import type { Message } from '../../shared/lib/messages'

export type RingDepthFilter = 'all' | 1 | 2 | 3
export type RingRelationFilter = 'all' | 'calls' | 'imports' | 'http'
export type RingCompatFilter = 'all' | 'confirmed_break' | 'needs_review' | 'distance_only'

const NON_HTTP_RELATIONS = [
  'CALLS',
  'REFERENCES',
  'IMPORTS',
  'INHERITS',
  'IMPLEMENTS',
  'USES_TYPE',
  'DEFINES',
  'DEPENDS_ON',
  'COMPOSES',
  'NAVIGATES_TO',
  'TESTED_BY'
] as const

const HTTP_RELATIONS = ['HTTP_CALLS', 'HANDLES'] as const

export function buildAffectedRelationFilter(relation: RingRelationFilter, includeHttp: boolean): string[] {
  let base: string[]
  if (relation === 'calls') {
    base = ['CALLS']
  } else if (relation === 'imports') {
    base = ['IMPORTS']
  } else if (relation === 'http') {
    base = includeHttp ? [...HTTP_RELATIONS] : [...NON_HTTP_RELATIONS]
  } else {
    base = [...NON_HTTP_RELATIONS]
  }

  if (includeHttp) {
    for (const rel of HTTP_RELATIONS) {
      if (!base.includes(rel)) base.push(rel)
    }
    return base
  }
  return base.filter((rel) => rel !== 'HTTP_CALLS' && rel !== 'HANDLES')
}

export function effectiveCompatibilityStatus(hit: AffectedHit): CompatibilityStatus {
  return hit.compatibility_status ?? 'distance_only'
}

export interface AffectedRingGroup {
  depth: 1 | 2 | 3
  hits: AffectedHit[]
}

export interface UseAffectedRingsOptions {
  projectId?: string
  changedNodes: GraphNode[]
}

export function useAffectedRings({ projectId, changedNodes }: UseAffectedRingsOptions) {
  const [stateProjectId, setStateProjectId] = useState(projectId)
  const [selectedSeedId, setSelectedSeedId] = useState<string | null>(null)
  const [depthFilter, setDepthFilter] = useState<RingDepthFilter>('all')
  const [relationFilter, setRelationFilter] = useState<RingRelationFilter>('all')
  const [includeHttp, setIncludeHttp] = useState<boolean>(false)
  const [compatFilter, setCompatFilter] = useState<RingCompatFilter>('all')

  const [result, setResult] = useState<AffectedResult | null>(null)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<Message | null>(null)

  const latestReq = useRef(0)

  if (stateProjectId !== projectId) {
    latestReq.current++
    setStateProjectId(projectId)
    setSelectedSeedId(null)
    setDepthFilter('all')
    setRelationFilter('all')
    setIncludeHttp(false)
    setCompatFilter('all')
    setResult(null)
    setLoading(false)
    setError(null)
  }

  const effectiveSeedId = useMemo(() => {
    if (changedNodes.length === 0) return null
    if (selectedSeedId && changedNodes.some((n) => n.id === selectedSeedId)) {
      return selectedSeedId
    }
    return changedNodes[0].id
  }, [changedNodes, selectedSeedId])

  const handleRelationChange = useCallback((next: RingRelationFilter) => {
    setRelationFilter(next)
    if (next === 'http') {
      setIncludeHttp(true)
    }
  }, [])

  const handleIncludeHttpChange = useCallback((next: boolean) => {
    setIncludeHttp(next)
    if (!next && relationFilter === 'http') {
      setRelationFilter('all')
    }
  }, [relationFilter])

  const fetchRings = useCallback(() => {
    if (!projectId || !effectiveSeedId) {
      latestReq.current++
      setResult(null)
      setLoading(false)
      setError(null)
      return
    }
    const affectedFn = typeof window !== 'undefined' ? window.nexgraph?.graph?.affected : undefined
    if (typeof affectedFn !== 'function') {
      return
    }
    const reqId = ++latestReq.current
    const depth = depthFilter === 'all' ? 3 : depthFilter
    const relation_filter = buildAffectedRelationFilter(relationFilter, includeHttp)
    setLoading(true)
    setError(null)
    affectedFn(projectId, {
      seed: effectiveSeedId,
      depth,
      relation_filter,
      include_http: includeHttp
    })
      .then((res) => {
        if (reqId !== latestReq.current) return
        setResult(res)
        setError(null)
      })
      .catch((e: unknown) => {
        if (reqId !== latestReq.current) return
        setError(errorMsg(e))
      })
      .finally(() => {
        if (reqId === latestReq.current) setLoading(false)
      })
  }, [projectId, effectiveSeedId, depthFilter, relationFilter, includeHttp])

  useEffect(() => {
    fetchRings()
    return () => {
      latestReq.current++
    }
  }, [fetchRings])

  const reload = useCallback(() => {
    fetchRings()
  }, [fetchRings])

  const filteredHits = useMemo(() => {
    const hits = result?.hits ?? []
    return hits.filter((hit) => {
      if (depthFilter !== 'all' && hit.depth !== depthFilter) return false
      if (compatFilter !== 'all') {
        const status = effectiveCompatibilityStatus(hit)
        if (status !== compatFilter) return false
      }
      return true
    })
  }, [result, depthFilter, compatFilter])

  const ringGroups = useMemo<AffectedRingGroup[]>(() => {
    const depths: (1 | 2 | 3)[] = depthFilter === 'all' ? [1, 2, 3] : [depthFilter]
    return depths.map((d) => ({
      depth: d,
      hits: filteredHits.filter((h) => h.depth === d)
    }))
  }, [filteredHits, depthFilter])

  return {
    selectedSeedId: effectiveSeedId,
    setSelectedSeedId,
    depthFilter,
    setDepthFilter,
    relationFilter,
    setRelationFilter: handleRelationChange,
    includeHttp,
    setIncludeHttp: handleIncludeHttpChange,
    compatFilter,
    setCompatFilter,
    result,
    filteredHits,
    ringGroups,
    loading,
    error,
    reload
  }
}
