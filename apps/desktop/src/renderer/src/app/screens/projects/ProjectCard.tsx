import type { ProjectSummary } from '@nexgraph/contracts/graph-types'
import { Icon } from '../../../shared/ui/icons'
import { formatDate } from '../../../shared/lib/locale'
import { shortPath } from '../../../shared/lib/formatPath'
import { vi, tr } from '../../../i18n/strings'

interface ProjectCardProps {
  project: ProjectSummary
  isGlobalMember: boolean
  disabled: boolean
  removeDisabled: boolean
  onOpen: () => void
  onAddGlobal: () => void
  onRequestRemove: () => void
}

/** Thẻ dự án gần đây trong lưới 2 cột; giữ đủ role/name/class `.recent-open` cho test và E2E. */
export function ProjectCard({
  project,
  isGlobalMember,
  disabled,
  removeDisabled,
  onOpen,
  onAddGlobal,
  onRequestRemove
}: ProjectCardProps) {
  const date = project.last_indexed_at != null ? new Date(project.last_indexed_at * 1000) : null

  return (
    <li className="projects-recent-row project-card" data-indexed={date ? 'true' : 'false'}>
      <button
        className="welcome-row recent-open project-card-open"
        type="button"
        disabled={disabled}
        onClick={onOpen}
        title={project.path}
      >
        <span className="project-card-top">
          <span className={`recent-dot${date ? ' is-indexed' : ''}`} aria-hidden="true" />
          <Icon name="folder" size={15} />
          <b className="project-card-name">{project.name}</b>
        </span>
        <span className="project-card-path muted mono">{shortPath(project.path, 58)}</span>
        <span className="project-card-meta">
          <span className={`projects-recent-date project-status-chip${date ? ' is-indexed' : ''}`}>
            {date ? (
              <time dateTime={date.toISOString()}>{formatDate(date, { dateStyle: 'medium' })}</time>
            ) : (
              tr('Chưa lập chỉ mục')
            )}
          </span>
          {project.is_git && (
            <span className="project-git-chip" title={tr('Kho Git')} aria-hidden="true">
              <Icon name="branch" size={11} />
              <span>Git</span>
            </span>
          )}
          {project.last_index_error && (
            <span className="projects-recent-warn muted small" role="status" title={project.last_index_error}>
              {vi.projects.indexError}
            </span>
          )}
        </span>
      </button>

      <span className="recent-row-actions project-card-actions">
        {!isGlobalMember ? (
          <button
            type="button"
            className="icon-button recent-remove recent-join"
            title={vi.globalGraph.addTo(project.name)}
            aria-label={vi.globalGraph.addTo(project.name)}
            disabled={disabled}
            onClick={onAddGlobal}
          >
            <Icon name="graph" size={15} />
          </button>
        ) : (
          <span className="recent-joined-slot" title={tr('Đã có trong Graph chung')} aria-hidden="true">✓</span>
        )}
        <button
          type="button"
          className="icon-button recent-remove recent-delete"
          title={tr('Gỡ khỏi danh sách')}
          aria-label={tr('Gỡ {name} khỏi danh sách', { name: project.name })}
          disabled={removeDisabled}
          onClick={onRequestRemove}
        >
          <Icon name="close" size={15} />
        </button>
      </span>
    </li>
  )
}
