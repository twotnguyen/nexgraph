// @vitest-environment jsdom
import { cleanup, render, screen } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../editor/monaco', () => ({ createEditor: vi.fn(), languageFor: vi.fn(() => 'plaintext') }))

import { setLocale } from '../../shared/lib/locale'
import { CollabBar, JoinDialog } from './CollabUi'
import * as collabModule from './collab'

afterEach(() => {
  cleanup()
  setLocale('vi')
  vi.restoreAllMocks()
})

describe('CollabUi — cảnh báo mạng tin cậy và tách riêng địa chỉ/mã mời', () => {
  it('JoinDialog hiển thị tách ô địa chỉ + mã mời và cảnh báo mạng LAN không mã hoá TLS (VI & EN)', () => {
    const { rerender } = render(<JoinDialog onClose={() => {}} onJoined={() => {}} />)
    expect(screen.getByText('Chỉ dùng trong mạng tin cậy (LAN) — kết nối WebSocket nội bộ không mã hoá TLS.')).toBeTruthy()
    expect(screen.getByPlaceholderText('ws://192.168.1.5:41234')).toBeTruthy()
    expect(screen.getByPlaceholderText('Dán mã mời')).toBeTruthy()

    setLocale('en')
    rerender(<JoinDialog onClose={() => {}} onJoined={() => {}} />)
    expect(screen.getByText('Use on a trusted network (LAN) only — internal WebSocket connections are not TLS-encrypted.')).toBeTruthy()
  })

  it('CollabBar khi chia sẻ hiển thị địa chỉ ws:// không chứa token, tách riêng mã mời và hiện cảnh báo mạng tin cậy', () => {
    vi.spyOn(collabModule, 'useCollab').mockReturnValue({
      role: 'host',
      file: 'src/app.ts',
      peers: 1,
      share: { addresses: ['192.168.1.5'], port: 41234, code: 'AbCdEfGhIjKlMnOpQrStUv', url: 'ws://192.168.1.5:41234' },
      remote: [],
      error: null
    })
    render(<CollabBar />)
    expect(screen.getByText('ws://192.168.1.5:41234')).toBeTruthy()
    expect(screen.getByText('AbCdEfGhIjKlMnOpQrStUv')).toBeTruthy()
    expect(screen.queryByText(/\?token=/)).toBeNull()
    expect(screen.getByText('Chỉ dùng trong mạng tin cậy (LAN) — kết nối WebSocket nội bộ không mã hoá TLS.')).toBeTruthy()
  })
})
