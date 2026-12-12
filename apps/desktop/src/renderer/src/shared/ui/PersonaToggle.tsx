import { tr } from '../../i18n/strings'
import { useLocale } from '../lib/locale'
import { PERSONAS, personaDescription, personaLabel, setPersona, usePersona, type Persona } from '../lib/persona'

interface Props {
  compact?: boolean
  onChange?: (next: Persona) => void
}

/** Công tắc chuyển mật độ hiển thị theo đối tượng (Tổng quan / Học mã / Chuyên sâu), giữ nguyên nút đang chọn. */
export function PersonaToggle({ compact = false, onChange }: Props) {
  useLocale()
  const persona = usePersona()
  const select = (next: Persona) => {
    setPersona(next)
    onChange?.(next)
  }
  return (
    <div
      className={`persona-toggle${compact ? ' is-compact' : ''}`}
      role="group"
      aria-label={tr('Mức chi tiết hiển thị')}
    >
      {PERSONAS.map((item) => (
        <button
          key={item}
          type="button"
          className={`persona-btn${persona === item ? ' active' : ''}`}
          aria-pressed={persona === item}
          title={personaDescription(item)}
          onClick={() => select(item)}
        >
          {personaLabel(item)}
        </button>
      ))}
    </div>
  )
}
