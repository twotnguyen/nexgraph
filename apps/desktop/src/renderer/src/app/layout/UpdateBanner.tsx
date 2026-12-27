import { tr } from '../../i18n/strings'
import { formatUpdateBytes, formatUpdateSpeed, useAppUpdate } from '../../shared/lib/useAppUpdate'
import { Icon } from '../../shared/ui/icons'

/**
 * Thanh thông báo cập nhật không chặn thao tác (đặt ngay dưới WorkbenchBar):
 * - Tự hiện khi phát hiện phiên bản mới lúc mở ứng dụng (Windows x64 & macOS arm64).
 * - Khi người dùng bấm xác nhận, hiện thanh tiến độ tải % / MB/s, xác thực SHA-512 rồi nút
 *   "Khởi động lại & cập nhật" để đóng sạch Engine/Nex, cài đè và tự khởi động lại sang bản mới.
 */
export function UpdateBanner() {
  const state = useAppUpdate()
  if (!state || state.dismissed) return null

  const activePhase = state.phase === 'available'
    || state.phase === 'downloading'
    || state.phase === 'verifying'
    || state.phase === 'ready'
  const manualNotice = state.manual === true && (
    state.phase === 'error'
    || state.phase === 'up-to-date'
    || state.phase === 'unsupported'
  )
  if (!activePhase && !manualNotice) return null

  const api = window.nexgraph?.update
  const tone = state.phase === 'ready'
    ? 'ready'
    : state.phase === 'error'
      ? 'error'
      : state.phase === 'up-to-date' || state.phase === 'unsupported'
        ? 'neutral'
        : 'info'

  const sizeLabel = formatUpdateBytes(state.sizeBytes)
  const transferred = formatUpdateBytes(state.transferredBytes)
  const total = formatUpdateBytes(state.totalBytes ?? state.sizeBytes)
  const speed = formatUpdateSpeed(state.bytesPerSecond)
  const pct = Math.max(0, Math.min(100, Math.round(state.percent ?? 0)))

  return (
    <div className={`update-banner update-banner--${tone}`} role="status" aria-live="polite" data-update-phase={state.phase}>
      <div className="update-banner-main">
        {state.phase === 'downloading' || state.phase === 'verifying'
          ? <span className="canvas-spinner" data-nx-spinner="true" aria-hidden="true" style={{ width: 14, height: 14 }} />
          : state.phase === 'ready'
            ? <Icon name="check" size={14} />
            : state.phase === 'error'
              ? <Icon name="shield" size={14} />
              : <Icon name="upgrades" size={14} />}
        <span className="update-banner-title">
          {state.message || (state.availableVersion
            ? tr('Đã có NexGraph {version}.', { version: state.availableVersion })
            : tr('Cập nhật NexGraph'))}
        </span>
        {state.phase === 'available' && sizeLabel && (
          <span className="update-banner-pill">{sizeLabel}</span>
        )}
        {state.phase === 'available' && state.canAutoInstall && (
          <span className="update-banner-pill" title={tr('Xác thực mã băm SHA-512 từ GitHub Releases trước khi cài đặt')}>
            SHA-512
          </span>
        )}
        {(state.phase === 'downloading' || state.phase === 'verifying') && (
          <div className="update-banner-progress">
            <div className="update-banner-track" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={pct}>
              <div className="update-banner-fill" style={{ width: `${state.phase === 'verifying' ? 100 : pct}%` }} />
            </div>
            <span className="update-banner-meta mono">
              {state.phase === 'verifying'
                ? tr('Đang kiểm tra SHA-512…')
                : [transferred && total ? `${transferred} / ${total}` : `${pct}%`, speed].filter(Boolean).join(' · ')}
            </span>
          </div>
        )}
        {state.phase === 'error' && state.detail && (
          <span className="update-banner-detail" title={state.detail}>{state.detail}</span>
        )}
      </div>

      <div className="update-banner-actions">
        {state.phase === 'available' && (
          <>
            <button type="button" className="primary update-banner-btn" onClick={() => void api?.download()}>
              {state.canAutoInstall ? tr('Cập nhật ngay') : tr('Tải bản mới')}
            </button>
            <button type="button" className="update-banner-btn" onClick={() => void api?.openReleasePage()}>
              {tr('Xem thay đổi')}
            </button>
            <button type="button" className="update-banner-btn ghost" onClick={() => void api?.dismiss()}>
              {tr('Để sau')}
            </button>
          </>
        )}
        {state.phase === 'ready' && (
          <>
            <button
              type="button"
              className="primary update-banner-btn"
              disabled={state.installOnQuit === true}
              onClick={() => void api?.installAndRestart()}
            >
              {state.installOnQuit ? tr('Đang chuẩn bị cài đặt…') : tr('Khởi động lại & cập nhật')}
            </button>
            <button type="button" className="update-banner-btn ghost" onClick={() => void api?.dismiss()}>
              {tr('Để sau')}
            </button>
          </>
        )}
        {state.phase === 'error' && (
          <>
            <button
              type="button"
              className="primary update-banner-btn"
              onClick={() => void (state.availableVersion ? api?.download() : api?.check())}
            >
              {tr('Thử lại')}
            </button>
            <button type="button" className="update-banner-btn" onClick={() => void api?.openReleasePage()}>
              {tr('Mở trang phát hành')}
            </button>
            <button type="button" className="update-banner-close" aria-label={tr('Đóng thông báo cập nhật')} onClick={() => void api?.dismiss()}>
              <Icon name="close" size={12} />
            </button>
          </>
        )}
        {(state.phase === 'downloading' || state.phase === 'verifying' || state.phase === 'up-to-date' || state.phase === 'unsupported') && (
          <button type="button" className="update-banner-close" aria-label={tr('Đóng thông báo cập nhật')} onClick={() => void api?.dismiss()}>
            <Icon name="close" size={12} />
          </button>
        )}
      </div>
    </div>
  )
}
