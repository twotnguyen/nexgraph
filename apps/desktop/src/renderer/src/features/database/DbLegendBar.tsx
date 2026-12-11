import { tr } from '../../i18n/strings'

/** Thanh chú giải đáy canvas theo chuẩn Editorial Precision (`diagram-design`). */
export function DbLegendBar() {
  return (
    <footer className="db-legend-bar" aria-label={tr('Chú giải sơ đồ cơ sở dữ liệu')}>
      <span className="db-legend-eyebrow">LEGEND</span>
      <span className="db-legend-item">
        <span className="db-legend-swatch is-table" aria-hidden="true" />
        <span>{tr('Bảng dữ liệu')}</span>
      </span>
      <span className="db-legend-item">
        <span className="db-legend-swatch is-group" aria-hidden="true" />
        <span>{tr('Nhóm schema')}</span>
      </span>
      <span className="db-legend-item">
        <span className="db-legend-chip" aria-hidden="true">PK</span>
        <span>{tr('Ràng buộc')}</span>
      </span>
      <span className="db-legend-item">
        <span className="db-legend-line is-fk" aria-hidden="true" />
        <span>{tr('Khoá ngoại (cột → cột)')}</span>
      </span>
      <span className="db-legend-item">
        <span className="db-legend-line is-cascade" aria-hidden="true" />
        <span>{tr('Xoá lan truyền (CASCADE)')}</span>
      </span>
      <span className="db-legend-item">
        <span className="db-legend-line is-set-null" aria-hidden="true" />
        <span>ON DELETE SET NULL</span>
      </span>
    </footer>
  )
}
