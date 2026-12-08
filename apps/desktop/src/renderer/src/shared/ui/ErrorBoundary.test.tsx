// @vitest-environment jsdom
import { render, screen } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { setLocale } from '../lib/locale'
import { ErrorBoundary } from './ErrorBoundary'

function Bomb({ shouldThrow, message = 'Lỗi thử nghiệm' }: { shouldThrow: boolean; message?: string }) {
  if (shouldThrow) throw new Error(message)
  return <div>Nội dung ổn định</div>
}

afterEach(() => {
  setLocale('vi')
  vi.restoreAllMocks()
})

describe('ErrorBoundary', () => {
  it('cô lập lỗi ở 1 pane, giữ nguyên pane bên cạnh và khôi phục khi bấm Thử lại', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const onError = vi.fn()
    let fail = true
    function PaneA() {
      return <Bomb shouldThrow={fail} message="Hỏng render pane A" />
    }

    render(
      <div>
        <ErrorBoundary name="Thanh bên" onError={onError}>
          <PaneA />
        </ErrorBoundary>
        <ErrorBoundary name="Vùng làm việc chính">
          <div>Pane B vẫn chạy bình thường</div>
        </ErrorBoundary>
      </div>
    )

    expect(screen.getByRole('alert')).toHaveTextContent('Vùng Thanh bên gặp sự cố hiển thị')
    expect(screen.getByRole('alert')).toHaveTextContent('Hỏng render pane A')
    expect(screen.getByText('Pane B vẫn chạy bình thường')).toBeInTheDocument()
    expect(onError).toHaveBeenCalledTimes(1)

    fail = false
    await userEvent.click(screen.getByRole('button', { name: 'Thử lại' }))
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('Nội dung ổn định')).toBeInTheDocument()
    expect(screen.getByText('Pane B vẫn chạy bình thường')).toBeInTheDocument()
  })

  it('hiển thị bản dịch tiếng Anh khi đổi locale sang en', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    setLocale('en')
    render(
      <ErrorBoundary name="Sidebar">
        <Bomb shouldThrow message="" />
      </ErrorBoundary>
    )
    expect(screen.getByRole('alert')).toHaveTextContent('The Sidebar pane encountered a display error')
    expect(screen.getByRole('alert')).toHaveTextContent('An unexpected error occurred while rendering this view.')
    expect(screen.getByRole('button', { name: 'Try again' })).toBeInTheDocument()
  })

  it('tự đặt lại lỗi khi resetKey thay đổi', () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const { rerender } = render(
      <ErrorBoundary name="Thanh bên" resetKey="explorer">
        <Bomb shouldThrow />
      </ErrorBoundary>
    )
    expect(screen.getByRole('alert')).toBeInTheDocument()

    rerender(
      <ErrorBoundary name="Thanh bên" resetKey="git">
        <Bomb shouldThrow={false} />
      </ErrorBoundary>
    )
    expect(screen.queryByRole('alert')).not.toBeInTheDocument()
    expect(screen.getByText('Nội dung ổn định')).toBeInTheDocument()
  })
})
