// @vitest-environment jsdom
import { act, fireEvent, render, screen } from '@testing-library/react'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { UpdateState } from '@nexgraph/contracts/update-types'
import { installNexgraph } from '../../test-utils'
import { UpdateBanner } from './UpdateBanner'

describe('UpdateBanner', () => {
  let listener: ((state: UpdateState) => void) | null = null
  let api: ReturnType<typeof installNexgraph>['api']

  beforeEach(() => {
    listener = null
    api = installNexgraph({
      update: {
        getState: vi.fn(async (): Promise<UpdateState> => ({
          phase: 'idle',
          currentVersion: '1.1.0-rc.1',
          platform: 'win32',
          canAutoInstall: true,
          signed: false
        })),
        onState: vi.fn((cb) => {
          listener = cb
          return () => { listener = null }
        })
      }
    }).api
  })

  it('ẩn khi idle, hiện thanh cập nhật khi có bản mới và gọi download/openReleasePage/dismiss', async () => {
    const { container } = render(<UpdateBanner />)
    expect(container.firstChild).toBeNull()

    act(() => {
      listener?.({
        phase: 'available',
        currentVersion: '1.1.0-rc.1',
        availableVersion: '1.2.0',
        sizeBytes: 850 * 1024 * 1024,
        platform: 'win32',
        canAutoInstall: true,
        signed: false,
        message: 'Đã có NexGraph 1.2.0 (hiện tại 1.1.0-rc.1).'
      })
    })

    expect(screen.getByText('Đã có NexGraph 1.2.0 (hiện tại 1.1.0-rc.1).')).toBeInTheDocument()
    expect(screen.getByText('850 MB')).toBeInTheDocument()
    expect(screen.getByText('SHA-512')).toBeInTheDocument()

    fireEvent.click(screen.getByRole('button', { name: 'Cập nhật ngay' }))
    expect(api.update?.download).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Xem thay đổi' }))
    expect(api.update?.openReleasePage).toHaveBeenCalledTimes(1)

    fireEvent.click(screen.getByRole('button', { name: 'Để sau' }))
    expect(api.update?.dismiss).toHaveBeenCalledTimes(1)
  })

  it('hiển thị tiến độ tải xuống, xác thực SHA-512 và nút Khởi động lại & cập nhật khi ready', () => {
    render(<UpdateBanner />)

    act(() => {
      listener?.({
        phase: 'downloading',
        currentVersion: '1.1.0-rc.1',
        availableVersion: '1.2.0',
        platform: 'darwin',
        canAutoInstall: true,
        signed: false,
        percent: 42,
        transferredBytes: 360 * 1024 * 1024,
        totalBytes: 872 * 1024 * 1024,
        bytesPerSecond: 18.5 * 1024 * 1024,
        message: 'Đang tải NexGraph 1.2.0 (42%)…'
      })
    })

    const bar = screen.getByRole('progressbar')
    expect(bar).toHaveAttribute('aria-valuenow', '42')
    expect(screen.getByText(/360 MB \/ 872 MB/)).toBeInTheDocument()

    act(() => {
      listener?.({
        phase: 'ready',
        currentVersion: '1.1.0-rc.1',
        availableVersion: '1.2.0',
        platform: 'darwin',
        canAutoInstall: true,
        signed: false,
        percent: 100,
        message: 'Đã tải xong NexGraph 1.2.0.'
      })
    })

    fireEvent.click(screen.getByRole('button', { name: 'Khởi động lại & cập nhật' }))
    expect(api.update?.installAndRestart).toHaveBeenCalledTimes(1)
  })
})
