import type { CSSProperties } from 'react'

export type SpinnerSize = 'xs' | 'sm' | 'md' | 'lg' | number

export interface SpinnerProps {
  /** Kích thước vòng xoay: preset (`xs`=12, `sm`=15, `md`=20, `lg`=24) hoặc số px cụ thể. */
  size?: SpinnerSize
  /** Nhãn trình đọc màn hình khi spinner đứng độc lập; bỏ trống nếu đi kèm chữ mô tả. */
  label?: string
  className?: string
  style?: CSSProperties
}

const SIZE_PX: Record<Exclude<SpinnerSize, number>, number> = {
  xs: 12,
  sm: 15,
  md: 20,
  lg: 24
}

/**
 * Vòng tròn tải SVG dùng chung cho toàn app.
 * Dùng `display: inline-block` + `transform-origin: center` + hai lớp vòng nền/cung nhấn bo tròn,
 * luôn xoay rõ ràng ở cả chế độ chuyển động đầy đủ lẫn `prefers-reduced-motion: reduce`.
 */
export function Spinner({ size = 'sm', label, className, style }: SpinnerProps) {
  const px = typeof size === 'number' ? Math.max(8, Math.round(size)) : SIZE_PX[size]
  const sizeClass = typeof size === 'string' ? ` nx-spinner--${size}` : ''
  const classes = `nx-spinner${sizeClass}${className ? ` ${className}` : ''}`
  const mergedStyle: CSSProperties = typeof size === 'number'
    ? { ...style, width: px, height: px }
    : (style ?? {})

  return (
    <svg
      className={classes}
      data-nx-spinner="true"
      viewBox="0 0 20 20"
      width={px}
      height={px}
      style={mergedStyle}
      role={label ? 'status' : undefined}
      aria-label={label || undefined}
      aria-hidden={label ? undefined : true}
    >
      <circle className="nx-spinner-track" cx="10" cy="10" r="7.5" />
      <circle className="nx-spinner-arc" cx="10" cy="10" r="7.5" />
    </svg>
  )
}
