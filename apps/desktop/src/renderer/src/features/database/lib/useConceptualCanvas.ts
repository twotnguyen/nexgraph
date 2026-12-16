import type { Edge, Node, NodeChange } from '@xyflow/react'
import type { DbConceptualEntity, DbConceptualRelationship } from '@nexgraph/contracts/db-types'
import { useCallback, useEffect, useMemo, useState } from 'react'
import { errorMsg } from '../../../shared/lib/errorText'
import type { Message } from '../../../shared/lib/messages'
import type { ConceptualBox } from './conceptualLayout'
import { CONCEPTUAL_ENTITY_CAP, filterConceptualModel } from './conceptualView'
import { useDbData } from './useDbData'

export interface ConceptualCanvasParams {
  projectId: string
  refreshKey: string | number
  schemaFilter: string | null
  query: string
  selectedTableId: string | null
  /** Tính vị trí; phải ổn định giữa các lần vẽ (bọc `useCallback`) vì đổi hàm là tính lại bố cục. */
  layout: (
    entities: readonly DbConceptualEntity[],
    relationships: readonly DbConceptualRelationship[]
  ) => Promise<Record<string, ConceptualBox>>
  /** Dựng nút và dây từ vị trí; cũng phải ổn định giữa các lần vẽ. */
  build: (params: {
    entities: readonly DbConceptualEntity[]
    relationships: readonly DbConceptualRelationship[]
    boxes: Readonly<Record<string, ConceptualBox>>
    selectedId: string | null
  }) => { nodes: Node[]; edges: Edge[] }
}

/**
 * Phần dùng chung của ERD khái niệm và UML class: tải mô hình khái niệm, lọc (kèm giới hạn 150 thực thể),
 * bố cục ELK, vị trí do người dùng kéo, rồi dựng nút và dây. Hai góc nhìn chỉ khác cách đo, cách vẽ nút và ký pháp bản số.
 */
export function useConceptualCanvas({
  projectId,
  refreshKey,
  schemaFilter,
  query,
  selectedTableId,
  layout,
  build
}: ConceptualCanvasParams) {
  const { data: model, loading, error, reload } = useDbData('conceptual', projectId, refreshKey)
  const [boxes, setBoxes] = useState<Record<string, ConceptualBox> | null>(null)
  const [dragged, setDragged] = useState<Record<string, { x: number; y: number }>>({})
  const [layoutError, setLayoutError] = useState<Message | null>(null)

  // Chỉ phụ thuộc thực thể được chọn khi vượt giới hạn: chọn bảng khác chỉ đổi vùng lân cận, không đổi bố cục khi còn dưới giới hạn.
  const overCap = (model?.entities.length ?? 0) > CONCEPTUAL_ENTITY_CAP
  const focusId = overCap ? selectedTableId : null
  const view = useMemo(
    () => (model ? filterConceptualModel(model, { schemaFilter, query, selectedId: focusId }) : null),
    [model, schemaFilter, query, focusId]
  )

  useEffect(() => {
    setDragged({})
    setLayoutError(null)
    if (!view || view.entities.length === 0) {
      setBoxes(null)
      return
    }
    let alive = true
    void layout(view.entities, view.relationships)
      .then((result) => {
        if (alive) setBoxes(result)
      })
      .catch((err: unknown) => {
        if (alive) setLayoutError(errorMsg(err))
      })
    return () => {
      alive = false
    }
  }, [view, layout])

  // Đổi cách bố cục (ký hiệu Chen, ẩn/hiện thuộc tính) thì vị trí đã kéo tay thuộc về bố cục cũ, bỏ đi.
  // biome-ignore lint/correctness/useExhaustiveDependencies: `layout` là tín hiệu đặt lại, không dùng bên trong.
  useEffect(() => {
    setDragged({})
  }, [layout])

  const handleNodesChange = useCallback((changes: NodeChange[]) => {
    const moved: Record<string, { x: number; y: number }> = {}
    for (const change of changes) {
      if (change.type === 'position' && change.position) moved[change.id] = change.position
    }
    if (Object.keys(moved).length > 0) setDragged((prev) => ({ ...prev, ...moved }))
  }, [])

  const flow = useMemo(() => {
    if (!view || !boxes) return { nodes: [] as Node[], edges: [] as Edge[] }
    const placed: Record<string, ConceptualBox> = {}
    for (const [id, box] of Object.entries(boxes)) placed[id] = dragged[id] ? { ...box, ...dragged[id] } : box
    return build({ entities: view.entities, relationships: view.relationships, boxes: placed, selectedId: selectedTableId })
  }, [view, boxes, dragged, selectedTableId, build])

  return { model, view, loading, error, reload, layoutError, flow, handleNodesChange }
}
