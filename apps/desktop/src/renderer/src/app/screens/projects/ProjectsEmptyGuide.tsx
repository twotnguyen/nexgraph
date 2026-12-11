import { Icon } from '../../../shared/ui/icons'
import { vi, tr } from '../../../i18n/strings'

interface ProjectsEmptyGuideProps {
  disabled: boolean
  onOpenFolder: () => void
}

/** Hướng dẫn 3 bước trực quan khi người dùng chưa mở dự án nào. */
export function ProjectsEmptyGuide({ disabled, onOpenFolder }: ProjectsEmptyGuideProps) {
  return (
    <div className="empty-guide">
      <div className="empty-guide-head">
        <h3>{tr('Bắt đầu với NexGraph trong 3 bước')}</h3>
        <p className="muted">{vi.projects.noRecent}</p>
      </div>

      <ol className="empty-guide-steps">
        <li className="empty-guide-step">
          <span className="empty-guide-num" aria-hidden="true">1</span>
          <div className="empty-guide-copy">
            <strong>{tr('Mở hoặc kéo thả thư mục')}</strong>
            <p className="muted">{tr('Chọn thư mục mã nguồn cục bộ, kéo thả vào cửa sổ hoặc clone từ GitHub/GitLab.')}</p>
          </div>
        </li>
        <li className="empty-guide-step">
          <span className="empty-guide-num" aria-hidden="true">2</span>
          <div className="empty-guide-copy">
            <strong>{tr('Dựng đồ thị tri thức')}</strong>
            <p className="muted">{tr('Tự động phân tích tệp, symbol, luồng gọi hàm và khối kiến trúc hoàn toàn trên máy.')}</p>
          </div>
        </li>
        <li className="empty-guide-step">
          <span className="empty-guide-num" aria-hidden="true">3</span>
          <div className="empty-guide-copy">
            <strong>{tr('Khám phá & làm việc cùng Nex')}</strong>
            <p className="muted">{tr('Tra cứu vùng ảnh hưởng, xem sơ đồ phụ thuộc và hỏi hoặc sửa mã có duyệt diff.')}</p>
          </div>
        </li>
      </ol>

      <div className="empty-guide-cta">
        <button type="button" className="primary empty-guide-btn" disabled={disabled} onClick={onOpenFolder}>
          <Icon name="folder" size={15} />
          <span>{tr('Mở thư mục dự án đầu tiên')}</span>
        </button>
      </div>
    </div>
  )
}
