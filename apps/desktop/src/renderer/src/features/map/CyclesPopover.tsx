import type { ImportCycles } from '@nexgraph/contracts/graph-types'
import { vi } from '../../i18n/strings'

interface Props {
  data: ImportCycles
  active: number | null
  onPick: (index: number | null) => void
}

const breakable = (file: string) =>
  file.split('/').flatMap((part, idx, arr) => (idx < arr.length - 1 ? [`${part}/`, <wbr key={arr.slice(0, idx + 1).join('/')} />] : [part]))

export function CyclesPopover({ data, active, onPick }: Props) {
  return (
    <div role="dialog" aria-label={vi.map.cycles(data.total)} className="cycles-popover">
      <ul>
        {data.cycles.map((c, i) => (
          <li key={c.files[0]}>
            <button type="button" aria-pressed={active === i} onClick={() => onPick(active === i ? null : i)}>
              <b className="cycle-title">{vi.map.cycleItem(c.size)}</b>
              <span className="mono muted cycle-files">
                {c.files.slice(0, 3).map((f, idx) => (
                  <span key={f}>{idx > 0 ? ', ' : ''}{breakable(f)}</span>
                ))}
                {c.size > 3 ? '…' : ''}
              </span>
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}
