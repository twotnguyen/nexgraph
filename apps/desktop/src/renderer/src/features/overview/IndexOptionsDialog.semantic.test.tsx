// @vitest-environment jsdom
import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, expect, it, vi } from 'vitest'
import { emptySemanticSearchStatus, installNexgraph } from '../../test-utils'
import { IndexOptionsDialog } from './IndexOptionsDialog'

describe('IndexOptionsDialog — tìm kiếm ngữ nghĩa cục bộ (H2)', () => {
  it('bật/tắt, tải model có tiến độ và huỷ tải gọi đúng IPC', async () => {
    let current = emptySemanticSearchStatus()
    const status = vi.fn(async () => current)
    const configure = vi.fn(async (_pid: string, enabled: boolean) => {
      current = emptySemanticSearchStatus({ ...current, enabled })
      return current
    })
    const startDownload = vi.fn(async () => {
      current = emptySemanticSearchStatus({ ...current, download: { state: 'downloading', file: 'model.onnx', received: 25, total: 100, percent: 25, error: null } })
      return current
    })
    const cancelDownload = vi.fn(async () => {
      current = emptySemanticSearchStatus({ ...current, download: { state: 'cancelled', file: null, received: 0, total: 100, percent: 0, error: null } })
      return current
    })
    installNexgraph({ semanticSearch: { status, configure, startDownload, cancelDownload } })
    const user = userEvent.setup()
    render(<IndexOptionsDialog projectId="p1" onSubmit={vi.fn()} onClose={() => {}} />)
    const toggle = await screen.findByRole('switch', { name: 'Tìm kiếm ngữ nghĩa cục bộ' })
    expect(toggle).toHaveAttribute('aria-checked', 'false')
    expect(screen.getByText(/Giấy phép MIT/)).toBeInTheDocument()
    await user.click(toggle)
    expect(configure).toHaveBeenCalledWith('p1', true)
    await waitFor(() => expect(screen.getByRole('switch', { name: 'Tìm kiếm ngữ nghĩa cục bộ' })).toHaveAttribute('aria-checked', 'true'))
    await user.click(screen.getByRole('button', { name: /Tải model ngữ nghĩa/ }))
    expect(startDownload).toHaveBeenCalledWith('p1')
    const bar = await screen.findByRole('progressbar', { name: 'Tiến độ tải model ngữ nghĩa' })
    expect((bar as HTMLProgressElement).value).toBe(25)
    expect(screen.getByText(/Đang tải model\.onnx… 25%/)).toBeInTheDocument()
    await user.click(screen.getByRole('button', { name: 'Huỷ tải' }))
    expect(cancelDownload).toHaveBeenCalledWith('p1')
    expect(await screen.findByText('Đã huỷ tải model.')).toBeInTheDocument()
  })

  it('hiện tiến độ nhúng, rồi số nút đã nhúng và số liệu lần cuối sau khi xong', async () => {
    const installed = { ...emptySemanticSearchStatus().model, installed: true, verified: true, path: '/models/multilingual-e5-small' }
    let current = emptySemanticSearchStatus({
      enabled: true, model: installed,
      index: { ...emptySemanticSearchStatus().index, state: 'running', model: 'multilingual-e5-small', embedded: 0, total: 5, done: 2 }
    })
    const status = vi.fn(async () => current)
    installNexgraph({ semanticSearch: { status } })
    render(<IndexOptionsDialog projectId="p1" onSubmit={vi.fn()} onClose={() => {}} />)
    const bar = await screen.findByRole('progressbar', { name: 'Tiến độ nhúng ngữ nghĩa' })
    expect((bar as HTMLProgressElement).value).toBe(2)
    expect(screen.getByText('Đang nhúng ngữ nghĩa 2/5 nút…')).toBeInTheDocument()
    current = emptySemanticSearchStatus({
      enabled: true, available: true, model: installed,
      index: { ...emptySemanticSearchStatus().index, state: 'done', model: 'multilingual-e5-small', embedded: 5, total: 5, done: 5, last_embedded: 1, last_unchanged: 4 }
    })
    expect(await screen.findByText(/Đã nhúng 5\/5 nút .*1 mới, 4 giữ nguyên, 0 đã xoá/)).toBeInTheDocument()
    expect(screen.getByText('Đã kiểm hash SHA-256 model ngữ nghĩa.')).toBeInTheDocument()
  }, 10000)
})
