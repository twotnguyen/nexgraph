import { useCallback } from 'react'
import type { ImportCycles } from '@nexgraph/contracts/graph-types'
import { tr, vi } from '../../i18n/strings'

interface Props {
  data: ImportCycles
  active: number | null
  onPick: (index: number | null) => void
  projectId?: string
  onOpenCode?: (file: string, line: number) => void
  onOpenNode?: (nodeId: string) => void
}

const breakable = (file: string) =>
  file.split('/').flatMap((part, idx, arr) => (idx < arr.length - 1 ? [`${part}/`, <wbr key={arr.slice(0, idx + 1).join('/')} />] : [part]))

const baseName = (file: string): string => file.split('/').pop() ?? file

export function CyclesPopover({ data, active, onPick, projectId, onOpenCode, onOpenNode }: Props) {
  const jumpToImport = useCallback(
    async (fromFile: string, toFile: string) => {
      if (!onOpenCode) {
        onOpenNode?.(`${fromFile}#file`)
        return
      }
      if (projectId && window.nexgraph?.graph?.archEvidence) {
        try {
          const items = await window.nexgraph.graph.archEvidence(projectId, `file:${fromFile}`, `file:${toFile}`, 5)
          const match = items.find((item) => item.file === fromFile && item.line > 0) ?? items[0]
          if (match) {
            onOpenCode(match.file, match.line)
            return
          }
        } catch {
          // Rơi sạch về mở đầu tệp nguồn nếu không tra được dòng import cụ thể.
        }
      }
      onOpenCode(fromFile, 1)
    },
    [projectId, onOpenCode, onOpenNode]
  )

  return (
    <div role="dialog" aria-label={vi.map.cycles(data.total)} className="cycles-popover">
      <ul>
        {data.cycles.map((c, i) => {
          const chain = c.files.length > 0 ? [...c.files, c.files[0]] : []
          const isExpanded = active === i
          return (
            <li key={`${i}:${c.files.join('>')}`} className={isExpanded ? 'is-active' : undefined}>
              <button type="button" aria-pressed={isExpanded} onClick={() => onPick(isExpanded ? null : i)}>
                <b className="cycle-title">{vi.map.cycleItem(c.size)}</b>
                <span className="mono muted cycle-files cycle-chain">
                  {chain.map((f, idx) => (
                    <span key={`${idx}:${f}`}>
                      {idx > 0 ? ' → ' : ''}
                      {breakable(f)}
                    </span>
                  ))}
                </span>
              </button>
              <p className="muted small cycle-explain">
                {tr('Chuỗi import khép kín qua {n} tệp; tách hợp đồng dùng chung hoặc đảo chiều một cạnh import để phá vòng.', { n: c.size })}
              </p>
              {(onOpenCode || onOpenNode) && c.files.length >= 2 && (
                <div className="cycle-jumps" role="group" aria-label={tr('Nhảy tới dòng import trong vòng')}>
                  {c.files.map((fromFile, idx) => {
                    const toFile = c.files[(idx + 1) % c.files.length]
                    return (
                      <button
                        key={`${fromFile}->${toFile}`}
                        type="button"
                        className="link small mono cycle-jump-btn"
                        title={`${fromFile} → ${toFile}`}
                        onClick={() => void jumpToImport(fromFile, toFile)}
                      >
                        {`${baseName(fromFile)} → ${baseName(toFile)}`}
                      </button>
                    )
                  })}
                </div>
              )}
            </li>
          )
        })}
      </ul>
    </div>
  )
}
