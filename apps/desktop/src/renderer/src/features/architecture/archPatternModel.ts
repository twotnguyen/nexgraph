import { useEffect, useState } from 'react'
import type { ArchLayerSummary, ArchPattern, ArchPatternConfidence } from '@nexgraph/contracts/graph-types'
import { tr } from '../../i18n/strings'
import { useLocale } from '../../shared/lib/locale'

const LAYER_COLORS: Record<string, string> = {
  presentation: 'var(--blue)',
  state: 'var(--magenta)',
  application: 'var(--violet)',
  domain: 'var(--teal)',
  data: 'var(--green)',
  infrastructure: 'var(--orange)',
  features: 'var(--blue)',
  shared: 'var(--amber)',
  general: 'var(--color-muted)',
  tests: 'var(--color-muted)'
}

export function layerColor(role: string): string {
  return LAYER_COLORS[role] ?? 'var(--blue)'
}

export function confidenceLabel(confidence: ArchPatternConfidence): string {
  if (confidence === 'high') return tr('Độ tin cậy cao')
  if (confidence === 'medium') return tr('Độ tin cậy trung bình')
  return tr('Độ tin cậy thấp')
}

export function hasVisiblePattern(pattern: ArchPattern | null): pattern is ArchPattern {
  return pattern !== null && (pattern.layers.length > 0 || pattern.frameworks.length > 0 || pattern.secondary_tags.length > 0 || pattern.summary.length > 0)
}

/** Kiểm tra một `ArchBlock` có thuộc tầng đang chọn không (ưu tiên khớp trực tiếp `block_ids`, sau đó kế thừa từ thư mục thuần tầng). */
export function isBlockInLayer(blockId: string, layer: ArchLayerSummary, allLayers: ArchLayerSummary[]): boolean {
  if (layer.block_ids.includes(blockId)) return true
  if (allLayers.some((other) => other.id !== layer.id && other.block_ids.includes(blockId))) return false
  const path = blockId.startsWith('dir:') ? blockId.slice(4) : blockId.startsWith('file:') ? blockId.slice(5) : null
  if (!path) return false
  const pureDirs = layer.block_ids.filter(
    (id) => id.startsWith('dir:') && !allLayers.some((other) => other.id !== layer.id && other.block_ids.includes(id))
  )
  return pureDirs.some((id) => path.startsWith(`${id.slice(4)}/`))
}

export function buildArchAskPrompt(pattern: ArchPattern): string {
  const layerNames = pattern.layers.filter((l) => l.role !== 'tests').map((l) => l.label).join(', ')
  if (pattern.violations_count > 0) {
    return tr('Phân tích kiến trúc "{name}" của dự án này (các tầng: {layers}) và giải thích {count} vi phạm chiều phụ thuộc cùng cách khắc phục.', {
      name: pattern.primary_name,
      layers: layerNames || pattern.primary_name,
      count: pattern.violations_count
    })
  }
  return tr('Phân tích kiến trúc "{name}" của dự án này (các tầng: {layers}), các điểm mạnh và đề xuất cải thiện ranh giới mô-đun.', {
    name: pattern.primary_name,
    layers: layerNames || pattern.primary_name
  })
}

export function useArchPattern(projectId: string, revision = 0, enabled = true): { pattern: ArchPattern | null; loading: boolean } {
  const locale = useLocale()
  const [pattern, setPattern] = useState<ArchPattern | null>(null)
  const [loading, setLoading] = useState(false)

  useEffect(() => {
    void revision
    if (!enabled || !window.nexgraph?.graph?.archPattern) {
      setPattern(null)
      setLoading(false)
      return
    }
    let alive = true
    setLoading(true)
    window.nexgraph.graph
      .archPattern(projectId, locale)
      .then((res) => { if (alive) setPattern(res) })
      .catch(() => { if (alive) setPattern(null) })
      .finally(() => { if (alive) setLoading(false) })
    return () => { alive = false }
  }, [projectId, revision, locale, enabled])

  return { pattern, loading }
}
