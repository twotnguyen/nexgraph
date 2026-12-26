// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { FlowPlayer } from './FlowPlayer'

describe('FlowPlayer', () => {
  afterEach(() => {
    vi.useRealTimers()
  })

  it('phát tự chuyển bước theo tốc độ và dừng ở bước cuối', () => {
    vi.useFakeTimers()
    const onChange = vi.fn()
    const { rerender } = render(<FlowPlayer count={3} index={0} onChange={onChange} />)
    fireEvent.click(screen.getByRole('button', { name: 'Phát' }))
    act(() => {
      vi.advanceTimersByTime(1500)
    })
    expect(onChange).toHaveBeenLastCalledWith(1)
    rerender(<FlowPlayer count={3} index={2} onChange={onChange} />)
    expect(screen.getByRole('button', { name: 'Phát' })).toBeInTheDocument() // tới cuối thì tự dừng
    expect(screen.getByText('Bước 3/3')).toBeInTheDocument()
  })

  it('nút Đầu/Trước bị vô hiệu ở bước 1, Sau/Cuối ở bước cuối; phím mũi tên và Space hoạt động', () => {
    const onChange = vi.fn()
    render(<FlowPlayer count={3} index={0} onChange={onChange} />)
    expect(screen.getByRole('button', { name: 'Trước' })).toBeDisabled()
    fireEvent.keyDown(screen.getByRole('group', { name: 'Bước 1/3' }), { key: 'ArrowRight' })
    expect(onChange).toHaveBeenCalledWith(1)
    fireEvent.keyDown(screen.getByRole('group', { name: 'Bước 1/3' }), { key: ' ' })
    expect(screen.getByRole('button', { name: 'Dừng' })).toBeInTheDocument()
  })

  it('CG-04: không chặn phím Space/Arrow khi người dùng đang gõ trong ô input bên trong player', () => {
    const onChange = vi.fn()
    render(<FlowPlayer count={3} index={0} onChange={onChange} />)
    const group = screen.getByRole('group', { name: 'Bước 1/3' })
    const input = document.createElement('input')
    group.appendChild(input)
    fireEvent.keyDown(input, { key: 'ArrowRight' })
    fireEvent.keyDown(input, { key: ' ' })
    expect(onChange).not.toHaveBeenCalled()
    expect(screen.getByRole('button', { name: 'Phát' })).toBeInTheDocument()
    input.remove()
  })

  it('đổi tốc độ 2× thì khoảng cách là 750 ms', () => {
    vi.useFakeTimers()
    const onChange = vi.fn()
    render(<FlowPlayer count={3} index={0} onChange={onChange} />)
    const radio2x = screen.getByRole('radio', { name: '2×' })
    fireEvent.click(radio2x)
    fireEvent.click(screen.getByRole('button', { name: 'Phát' }))
    act(() => {
      vi.advanceTimersByTime(750)
    })
    expect(onChange).toHaveBeenLastCalledWith(1)
  })

  it('tô phân biệt dòng điều kiện nhánh với tác dụng phụ, lọc tương tác và bấm nhảy tới dòng', () => {
    const onSelectLine = vi.fn()
    const onFilterChange = vi.fn()
    const { container } = render(
      <FlowPlayer
        count={4}
        index={1}
        onChange={vi.fn()}
        guards={[
          { condition: 'paid', negated: true, expression: '!paid', line: 3 },
          { condition: 'course', negated: false, expression: 'course', line: 4 }
        ]}
        effects={[
          { category: 'db', detail: 'enroll()', line: 4 },
          { category: 'http', detail: 'res.status(201)', line: 9, status_code: 201 }
        ]}
        parallelGroup={{ group_id: 'parallel:L6:Promise.all', kind: 'Promise.all', ordered: false }}
        missingReason="ast_parse_error"
        onSelectLine={onSelectLine}
        onFilterChange={onFilterChange}
      />
    )

    const guardChips = container.querySelectorAll('[data-line-kind="guard"]')
    const effectChips = container.querySelectorAll('[data-line-kind="effect"]')
    expect(guardChips).toHaveLength(2)
    expect(effectChips).toHaveLength(2)
    expect(guardChips[0].className).toContain('is-guard')
    expect(effectChips[0].className).toContain('is-effect')
    expect(screen.getByText(/Song song · Promise\.all/)).toBeInTheDocument()
    expect(screen.getByText(/ast_parse_error/)).toBeInTheDocument()
    expect(screen.getByText(/HTTP 201/)).toBeInTheDocument()

    // Bấm vào dòng điều kiện -> gọi onSelectLine(3)
    fireEvent.click(guardChips[0])
    expect(onSelectLine).toHaveBeenCalledWith(3)

    // Lọc chỉ còn Tác dụng phụ
    fireEvent.click(screen.getByRole('button', { name: 'Tác dụng phụ (2)' }))
    expect(onFilterChange).toHaveBeenLastCalledWith('effects')
    expect(container.querySelectorAll('[data-line-kind="guard"]')).toHaveLength(0)
    expect(container.querySelectorAll('[data-line-kind="effect"]')).toHaveLength(2)

    // Lọc chỉ còn Điều kiện nhánh
    fireEvent.click(screen.getByRole('button', { name: 'Điều kiện nhánh (2)' }))
    expect(onFilterChange).toHaveBeenLastCalledWith('guards')
    expect(container.querySelectorAll('[data-line-kind="guard"]')).toHaveLength(2)
    expect(container.querySelectorAll('[data-line-kind="effect"]')).toHaveLength(0)
  })
})
