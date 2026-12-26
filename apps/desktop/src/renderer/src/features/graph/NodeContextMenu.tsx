import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { GraphNode } from '@nexgraph/contracts/graph-types'
import { vi } from '../../i18n/strings'

interface Props {
  node: GraphNode
  x: number
  y: number
  onFindPath: (node: GraphNode) => void
  onImpact: (node: GraphNode) => void
  onExport: (node: GraphNode) => void
  onClose: () => void
}

const EDGE_MARGIN = 8

export function NodeContextMenu({ node, x, y, onFindPath, onImpact, onExport, onClose }: Props) {
  const menuRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number }>({ left: x, top: y })

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') onClose()
    }
    document.addEventListener('keydown', onKey)
    return () => document.removeEventListener('keydown', onKey)
  }, [onClose])

  useLayoutEffect(() => {
    const vw = typeof window !== 'undefined' ? window.innerWidth : 0
    const vh = typeof window !== 'undefined' ? window.innerHeight : 0
    const rect = menuRef.current?.getBoundingClientRect()
    const w = rect?.width && rect.width > 0 ? rect.width : 196
    const h = rect?.height && rect.height > 0 ? rect.height : 120
    const left = vw > 0 ? Math.max(EDGE_MARGIN, Math.min(x, vw - w - EDGE_MARGIN)) : x
    const top = vh > 0 ? Math.max(EDGE_MARGIN, Math.min(y, vh - h - EDGE_MARGIN)) : y
    setPos({ left, top })
  }, [x, y])

  const item = (label: string, fn: (n: GraphNode) => void) => (
    <button type="button" role="menuitem" onClick={() => { fn(node); onClose() }}>{label}</button>
  )
  return (
    <>
      <div className="menu-backdrop" onClick={onClose} onContextMenu={(e) => { e.preventDefault(); onClose() }} />
      <div ref={menuRef} role="menu" aria-label={node.label} className="context-menu" style={{ left: pos.left, top: pos.top }}>
        {item(vi.nodeMenu.findPath, onFindPath)}
        {item(vi.nodeMenu.impact, onImpact)}
        {item(vi.nodeMenu.export, onExport)}
      </div>
    </>
  )
}
