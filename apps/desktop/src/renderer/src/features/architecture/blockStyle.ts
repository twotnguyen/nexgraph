import type { BlockKind } from '@nexgraph/contracts/graph-types'

const COLORS: Record<BlockKind, string> = {
  directory: 'var(--blue)',
  package: 'var(--violet)',
  community: 'var(--violet)',
  file: 'var(--teal)',
  group: 'var(--orange)'
}

export const blockColor = (kind: BlockKind): string => COLORS[kind]
