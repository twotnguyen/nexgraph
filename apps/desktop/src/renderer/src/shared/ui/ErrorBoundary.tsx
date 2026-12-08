import { Component, type ErrorInfo, type ReactNode } from 'react'
import { tr } from '../../i18n/strings'
import './error-boundary.css'

export interface ErrorBoundaryProps {
  /** Tên vùng để thông báo rõ phần nào gặp sự cố. */
  name?: string
  /** Khi khoá đổi (đổi dự án/thẻ/bảng), tự đặt lại trạng thái lỗi để thử hiển thị lại. */
  resetKey?: string | number | null
  /** Gọi khi bắt được lỗi trong lúc render hoặc vòng đời con. */
  onError?: (error: Error, info: ErrorInfo) => void
  /** Tuỳ chỉnh giao diện dự phòng. */
  fallback?: (error: Error, reset: () => void) => ReactNode
  /** Lớp CSS bổ sung cho khung dự phòng (giữ kích thước slot trong bố cục). */
  className?: string
  /** Ẩn khung dự phòng khi vùng chứa đang ẩn (vd. terminal ẩn). */
  hidden?: boolean
  children: ReactNode
}

interface State {
  error: Error | null
}

/** Ranh giới lỗi dùng chung: cô lập lỗi render trong từng pane, cho phép thử lại mà không làm sập toàn ứng dụng. */
export class ErrorBoundary extends Component<ErrorBoundaryProps, State> {
  state: State = { error: null }

  static getDerivedStateFromError(error: Error): State {
    return { error }
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    this.props.onError?.(error, info)
    console.error(`[ErrorBoundary${this.props.name ? `:${this.props.name}` : ''}]`, error, info.componentStack)
  }

  componentDidUpdate(prevProps: ErrorBoundaryProps): void {
    if (this.state.error && prevProps.resetKey !== this.props.resetKey) {
      this.setState({ error: null })
    }
  }

  private reset = (): void => {
    this.setState({ error: null })
  }

  render(): ReactNode {
    const { error } = this.state
    if (!error) return this.props.children
    if (this.props.fallback) return this.props.fallback(error, this.reset)
    const { name, className, hidden } = this.props
    const title = name ? tr('Vùng {name} gặp sự cố hiển thị', { name }) : tr('Khung này gặp sự cố hiển thị')
    const detail = error.message?.trim() || tr('Đã xảy ra lỗi không mong muốn khi hiển thị giao diện.')
    return (
      <div role="alert" hidden={hidden} className={className ? `error-boundary ${className}` : 'error-boundary'}>
        <p className="error-boundary-title">{title}</p>
        <p className="error-boundary-message">{detail}</p>
        <button type="button" className="error-boundary-retry" onClick={this.reset}>
          {tr('Thử lại')}
        </button>
      </div>
    )
  }
}
