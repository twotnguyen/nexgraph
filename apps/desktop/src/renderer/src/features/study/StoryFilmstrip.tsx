import { canOpenPageSource } from '@nexgraph/contracts/graph-pages'
import type { DiagramIr, StoryFilmstripData, StoryScene } from '@nexgraph/contracts/m3-analysis'
import type { StudyPlanData } from '@nexgraph/contracts/m4-views'
import { type KeyboardEvent, useCallback, useEffect, useMemo, useState } from 'react'
import { tr } from '../../i18n/strings'
import { type Message, msg, msgText } from '../../shared/lib/messages'
import { Icon } from '../../shared/ui/icons'
import type { ViewAskContext } from '../../shared/ui/ViewShell'

export interface StoryFilmstripProps {
  projectId: string
  storyData?: StoryFilmstripData | null
  studyData?: StudyPlanData | null
  diagramIr?: DiagramIr | null
  storyNotice?: Message | null
  defaultReduceMotion?: boolean
  onOpenCode: (file: string, line?: number, endLine?: number) => void
  onOpenNode?: (nodeId: string) => void
  onAskNex?: (context: ViewAskContext) => void
}

function normalizePositiveLine(rawLine: unknown, fallback = 1): number {
  if (typeof rawLine === 'number' && Number.isFinite(rawLine) && rawLine >= 1) {
    return Math.floor(rawLine)
  }
  return fallback
}

/** Trích xuất an toàn chuỗi đường dẫn tệp và số dòng từ anchor/file bất kỳ (không bao giờ trả `[object Object]`). */
export function resolveSceneSourceAnchor(
  rawFile: unknown,
  rawLine?: unknown
): { file: string | null; line: number } {
  const defaultLine = normalizePositiveLine(rawLine, 1)
  if (typeof rawFile === 'string') {
    const clean = rawFile.trim()
    return { file: clean || null, line: defaultLine }
  }
  if (Array.isArray(rawFile)) {
    for (const item of rawFile) {
      const resolved = resolveSceneSourceAnchor(item, rawLine)
      if (resolved.file) return resolved
    }
    return { file: null, line: defaultLine }
  }
  if (rawFile && typeof rawFile === 'object') {
    const obj = rawFile as Record<string, unknown>
    const candidate = obj.file ?? obj.path ?? obj.rel_path ?? obj.source_file
    const candidateLine = normalizePositiveLine(obj.line ?? obj.line_start ?? obj.source_line, defaultLine)
    if (typeof candidate === 'string' && candidate.trim()) {
      return { file: candidate.trim(), line: candidateLine }
    }
  }
  return { file: null, line: defaultLine }
}

function normalizeSceneNodeIds(rawIds: unknown): string[] {
  if (!Array.isArray(rawIds)) return []
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of rawIds) {
    let str = ''
    if (typeof item === 'string') {
      str = item.trim()
    } else if (item && typeof item === 'object') {
      const rec = item as Record<string, unknown>
      const raw = rec.node_id ?? rec.id ?? rec.label
      if (typeof raw === 'string') str = raw.trim()
    }
    if (str && !seen.has(str)) {
      seen.add(str)
      out.push(str)
    }
  }
  return out
}

function prefersSystemReducedMotion(): boolean {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false
  try {
    return window.matchMedia('(prefers-reduced-motion: reduce)').matches
  } catch {
    return false
  }
}

function sceneKindLabel(kind: StoryScene['kind']): string {
  if (kind === 'overview') return tr('Toàn cảnh')
  if (kind === 'business') return tr('Nghiệp vụ')
  if (kind === 'detail') return tr('Chi tiết')
  return tr('Kết mạch')
}

function pickUniqueStrings(values: ReadonlyArray<string | null | undefined>, limit: number): string[] {
  const out: string[] = []
  const seen = new Set<string>()
  for (const val of values) {
    if (typeof val !== 'string') continue
    const clean = val.trim()
    if (!clean || seen.has(clean)) continue
    seen.add(clean)
    out.push(clean)
    if (out.length >= limit) break
  }
  return out
}

/**
 * Dựng chuỗi 3 cảnh kể chuyện kiến trúc hoàn toàn tất định 0-LLM (toàn cảnh → nghiệp vụ → chi tiết + kết mạch).
 * Dùng chung tập ID ổn định từ I02 (`DiagramIr`) hoặc các chặng/bài học trong `StudyPlanData`.
 */
export function buildDeterministicStoryFilmstrip(
  studyData: StudyPlanData | null | undefined,
  opts?: { projectId?: string; diagramIr?: DiagramIr | null }
): StoryFilmstripData {
  const ir = opts?.diagramIr ?? null
  const stages = [...(studyData?.stages ?? [])].sort((a, b) => a.order - b.order)
  const lessons = studyData?.feature_lessons ?? studyData?.lessons ?? []
  const glossary = studyData?.glossary ?? []
  const irNodes = ir?.nodes ?? []
  const irEdges = ir?.edges ?? []

  const firstStage = stages[0]
  const midStage = stages[Math.min(1, Math.max(0, stages.length - 1))]
  const lastStage = stages[Math.max(0, stages.length - 1)]
  const firstLesson = lessons[0]
  const firstLessonSteps = firstLesson?.steps ?? firstLesson?.by_goal?.learn ?? []

  // Cảnh 1: Toàn cảnh
  const overviewIrNodes = irNodes.slice(0, 3)
  const overviewStageNodes = firstStage?.focus_nodes ?? []
  const overviewNodeIds = pickUniqueStrings(
    [
      ...overviewIrNodes.map((n) => n.source_node_id ?? n.id),
      ...overviewStageNodes.map((n) => n.id)
    ],
    4
  )
  const overviewFile =
    overviewIrNodes.find((n) => canOpenPageSource(n.file))?.file ??
    overviewStageNodes.find((n) => canOpenPageSource(n.file))?.file ??
    null
  const overviewLine =
    overviewIrNodes.find((n) => n.file === overviewFile)?.line ??
    overviewStageNodes.find((n) => n.file === overviewFile)?.line ??
    (overviewFile ? 1 : null)

  // Cảnh 2: Nghiệp vụ
  const businessIrNodes = irNodes.slice(3, 6)
  const businessStageNodes = midStage?.focus_nodes ?? []
  const businessNodeIds = pickUniqueStrings(
    [
      ...businessIrNodes.map((n) => n.source_node_id ?? n.id),
      ...firstLessonSteps.map((s) => s.node_id),
      ...businessStageNodes.map((n) => n.id)
    ],
    4
  )
  const businessFile =
    businessIrNodes.find((n) => canOpenPageSource(n.file))?.file ??
    firstLessonSteps.find((s) => canOpenPageSource(s.file))?.file ??
    businessStageNodes.find((n) => canOpenPageSource(n.file))?.file ??
    null
  const businessLine =
    businessIrNodes.find((n) => n.file === businessFile)?.line ??
    firstLessonSteps.find((s) => s.file === businessFile)?.line_start ??
    businessStageNodes.find((n) => n.file === businessFile)?.line ??
    (businessFile ? 1 : null)

  // Cảnh 3: Chi tiết + Kết mạch
  const detailIrNodes = irNodes.slice(6, 9)
  const detailStageNodes = lastStage?.focus_nodes ?? []
  const detailLessonStep = firstLessonSteps[firstLessonSteps.length - 1]
  const detailGlossary = glossary.find((g) => canOpenPageSource(g.file))
  const detailNodeIds = pickUniqueStrings(
    [
      ...detailIrNodes.map((n) => n.source_node_id ?? n.id),
      detailLessonStep?.node_id,
      ...detailStageNodes.map((n) => n.id),
      detailGlossary?.node_id
    ],
    4
  )
  const detailFile =
    detailIrNodes.find((n) => canOpenPageSource(n.file))?.file ??
    (detailLessonStep && canOpenPageSource(detailLessonStep.file) ? detailLessonStep.file : null) ??
    detailStageNodes.find((n) => canOpenPageSource(n.file))?.file ??
    detailGlossary?.file ??
    null
  const detailLine =
    detailIrNodes.find((n) => n.file === detailFile)?.line ??
    (detailLessonStep && detailLessonStep.file === detailFile ? detailLessonStep.line_start : null) ??
    detailStageNodes.find((n) => n.file === detailFile)?.line ??
    (detailGlossary && detailGlossary.file === detailFile ? detailGlossary.line ?? 1 : null) ??
    (detailFile ? 1 : null)

  const allIrIds = pickUniqueStrings([...overviewNodeIds, ...businessNodeIds, ...detailNodeIds], 9)
  const closingSummary =
    allIrIds.length > 0
      ? tr(
          'Kết mạch 0-LLM: Toàn cảnh ({n1} neo) → Nghiệp vụ ({n2} neo) → Chi tiết ({n3} neo), bám sát {total} định danh ổn định trên {edges} cạnh có chứng cứ.',
          {
            n1: overviewNodeIds.length,
            n2: businessNodeIds.length,
            n3: detailNodeIds.length,
            total: allIrIds.length,
            edges: irEdges.length
          }
        )
      : tr('Kết mạch 0-LLM: Chưa đủ neo mã nguồn trong tập ID hiện tại — hãy lập chỉ mục lại hoặc chọn sơ đồ I02.')

  const scenes: StoryScene[] = [
    {
      id: 'story-scene-overview',
      order: 1,
      kind: 'overview',
      title: firstStage?.title ? tr('Toàn cảnh: {t}', { t: firstStage.title }) : tr('Toàn cảnh kiến trúc'),
      narration:
        firstStage?.description ||
        tr('Xác định các điểm vào và khối kiến trúc chính của dự án dựa trên tập ID ổn định (0-LLM).'),
      node_ids: overviewNodeIds,
      edge_ids: irEdges.slice(0, 4).map((e) => e.id),
      file: overviewFile,
      line: overviewLine,
      target_missing: !overviewFile && overviewNodeIds.length === 0,
      skip_available: true
    },
    {
      id: 'story-scene-business',
      order: 2,
      kind: 'business',
      title: firstLesson?.title
        ? tr('Nghiệp vụ: {t}', { t: firstLesson.title })
        : midStage?.title
          ? tr('Nghiệp vụ: {t}', { t: midStage.title })
          : tr('Luồng nghiệp vụ chính'),
      narration:
        firstLesson?.rationale ||
        midStage?.description ||
        tr('Theo dõi luồng xử lý nghiệp vụ xuyên qua controller, service và các bước điều phối chính.'),
      node_ids: businessNodeIds,
      edge_ids: irEdges.slice(4, 8).map((e) => e.id),
      file: businessFile,
      line: businessLine,
      target_missing: !businessFile && businessNodeIds.length === 0,
      skip_available: true
    },
    {
      id: 'story-scene-detail',
      order: 3,
      kind: 'detail',
      title: lastStage?.title ? tr('Chi tiết: {t}', { t: lastStage.title }) : tr('Chi tiết thực thi & Kết mạch'),
      narration:
        detailLessonStep?.purpose ||
        lastStage?.description ||
        tr('Đi sâu tới hàm/bảng lưu trữ cụ thể và chốt lại mạch liên kết toàn bộ 3 cảnh.'),
      node_ids: detailNodeIds,
      edge_ids: irEdges.slice(8, 12).map((e) => e.id),
      file: detailFile,
      line: detailLine,
      target_missing: !detailFile && detailNodeIds.length === 0,
      skip_available: true,
      closing_summary: closingSummary
    }
  ]

  return {
    project_id: opts?.projectId ?? studyData?.project_id,
    revision: ir?.revision ?? studyData?.source_revision ?? null,
    deterministic: true,
    scenes,
    ir_ids: allIrIds
  }
}

export function StoryFilmstrip({
  projectId,
  storyData,
  studyData,
  diagramIr,
  storyNotice,
  defaultReduceMotion,
  onOpenCode,
  onOpenNode,
  onAskNex
}: StoryFilmstripProps) {
  const baseFilmstrip = useMemo(
    () => storyData ?? buildDeterministicStoryFilmstrip(studyData, { projectId, diagramIr }),
    [storyData, studyData, projectId, diagramIr]
  )

  const [orderedScenes, setOrderedScenes] = useState<StoryScene[]>(baseFilmstrip.scenes)
  const [activeIndex, setActiveIndex] = useState(0)
  const [returnIndex, setReturnIndex] = useState<number | null>(null)
  const [reduceMotion, setReduceMotion] = useState<boolean>(
    () => defaultReduceMotion ?? prefersSystemReducedMotion()
  )
  const [skipNotice, setSkipNotice] = useState<Message | null>(null)

  useEffect(() => {
    setOrderedScenes(baseFilmstrip.scenes)
    setActiveIndex(0)
    setReturnIndex(null)
    setSkipNotice(null)
  }, [baseFilmstrip])

  const safeIndex = orderedScenes.length > 0 ? Math.min(activeIndex, orderedScenes.length - 1) : 0
  const activeScene = orderedScenes[safeIndex] ?? null

  const goToScene = useCallback(
    (nextIndex: number, opts?: { fromSkip?: boolean }) => {
      if (orderedScenes.length === 0) return
      const clamped = Math.max(0, Math.min(nextIndex, orderedScenes.length - 1))
      if (opts?.fromSkip) {
        setReturnIndex(safeIndex)
      }
      setActiveIndex(clamped)
    },
    [orderedScenes.length, safeIndex]
  )

  const handleSkipMissingScene = useCallback(() => {
    if (!activeScene || orderedScenes.length === 0) return
    const total = orderedScenes.length
    let targetIdx = -1
    for (let offset = 1; offset < total; offset++) {
      const candidateIdx = (safeIndex + offset) % total
      if (!orderedScenes[candidateIdx].target_missing) {
        targetIdx = candidateIdx
        break
      }
    }
    if (targetIdx < 0) {
      setSkipNotice(msg('Tất cả các cảnh đều đang thiếu đích mã nguồn.'))
      return
    }
    setReturnIndex(safeIndex)
    setActiveIndex(targetIdx)
    setSkipNotice(
      msg('Đã bỏ qua cảnh "{title}" (mất đích) và chuyển tới cảnh #{order}.', {
        title: activeScene.title,
        order: targetIdx + 1
      })
    )
  }, [activeScene, orderedScenes, safeIndex])

  const handleReturnRegion = useCallback(() => {
    if (returnIndex === null) return
    const target = Math.max(0, Math.min(returnIndex, orderedScenes.length - 1))
    setActiveIndex(target)
    setReturnIndex(null)
    setSkipNotice(null)
  }, [orderedScenes.length, returnIndex])

  const handleMoveScene = useCallback(
    (index: number, delta: -1 | 1) => {
      const next = index + delta
      if (next < 0 || next >= orderedScenes.length) return
      setOrderedScenes((cur) => {
        const copy = [...cur]
        const [moved] = copy.splice(index, 1)
        copy.splice(next, 0, moved)
        return copy.map((sc, idx) => ({ ...sc, order: idx + 1 }))
      })
      if (activeIndex === index) setActiveIndex(next)
      else if (activeIndex === next) setActiveIndex(index)
    },
    [activeIndex, orderedScenes.length]
  )

  const handleStripKeyDown = useCallback(
    (event: KeyboardEvent<HTMLElement>) => {
      if (orderedScenes.length === 0) return
      const target = event.target as HTMLElement | null
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return
      }
      if (event.metaKey && !event.ctrlKey && !event.altKey && !event.shiftKey) {
        if (event.key === 'ArrowLeft') {
          event.preventDefault()
          event.stopPropagation()
          goToScene(0)
          return
        }
        if (event.key === 'ArrowRight') {
          event.preventDefault()
          event.stopPropagation()
          goToScene(orderedScenes.length - 1)
          return
        }
      }
      if (event.metaKey || event.ctrlKey || event.altKey || event.shiftKey) return
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
        event.preventDefault()
        goToScene(safeIndex + 1)
      } else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
        event.preventDefault()
        goToScene(safeIndex - 1)
      } else if (event.key === 'Home') {
        event.preventDefault()
        goToScene(0)
      } else if (event.key === 'End') {
        event.preventDefault()
        goToScene(orderedScenes.length - 1)
      }
    },
    [goToScene, orderedScenes.length, safeIndex]
  )

  const handleAskNexStory = useCallback(() => {
    if (!onAskNex) return
    onAskNex({
      viewId: 'study',
      title: tr('Kể chuyện kiến trúc 3 cảnh (H05)'),
      summary: tr(
        'Đề nghị lời dẫn cho 3 cảnh kể chuyện kiến trúc (chế độ chỉ đọc) dựa trên tập ID tất định: {ids}. Hãy giữ nguyên các ID hợp lệ để đối chiếu với bản 0-LLM.',
        {
          ids: baseFilmstrip.ir_ids.join(', ') || tr('chưa có ID')
        }
      ),
      filters: {
        mode: 'ask',
        intent: 'story',
        deterministic: 'true',
        irIds: baseFilmstrip.ir_ids.join(',')
      },
      entityIds: baseFilmstrip.ir_ids.slice(0, 12)
    })
  }, [baseFilmstrip.ir_ids, onAskNex])

  const activeSceneAnchor = activeScene
    ? resolveSceneSourceAnchor(activeScene.file, activeScene.line)
    : { file: null, line: 1 }
  const activeSceneNodeIds = activeScene ? normalizeSceneNodeIds(activeScene.node_ids) : []
  const canOpenSceneSource = Boolean(activeSceneAnchor.file && canOpenPageSource(activeSceneAnchor.file))

  return (
    <section
      className="study-card study-story-filmstrip"
      aria-label={tr('Filmstrip kể chuyện kiến trúc 3 cảnh (0-LLM)')}
      data-reduce-motion={reduceMotion ? 'true' : 'false'}
      onKeyDown={handleStripKeyDown}
    >
      <header className="study-story-header">
        <div>
          <div className="study-detail-kicker" style={{ flexWrap: 'wrap', alignItems: 'center' }}>
            <span>{tr('Kể chuyện kiến trúc (H05 · 0-LLM)')}</span>
            <span className="study-story-counter">· {safeIndex + 1}/{orderedScenes.length}</span>
            {baseFilmstrip.revision && <span>· {baseFilmstrip.revision}</span>}
          </div>
          <h3 className="study-detail-title">{tr('Chuỗi 3 cảnh: Toàn cảnh → Nghiệp vụ → Chi tiết')}</h3>
        </div>
        <div className="study-story-actions">
          <button
            type="button"
            className="study-pill-btn"
            aria-pressed={reduceMotion}
            onClick={() => setReduceMotion((v) => !v)}
          >
            {reduceMotion ? tr('Đang tắt hiệu ứng') : tr('Tắt hiệu ứng')}
          </button>
          {returnIndex !== null && (
            <button type="button" className="study-return-btn" onClick={handleReturnRegion}>
              {tr('Quay lại vùng trước')}
            </button>
          )}
          {onAskNex && (
            <button type="button" className="study-nex-btn" onClick={handleAskNexStory}>
              <Icon name="chat" size={14} />
              <span>{tr('Hỏi Nex đề nghị cảnh')}</span>
            </button>
          )}
        </div>
      </header>

      {storyNotice && (
        <p className="study-notice" role="status">
          {msgText(storyNotice)}
        </p>
      )}

      {skipNotice && (
        <p className="study-notice" role="status">
          {msgText(skipNotice)}
        </p>
      )}

      <div
        className="study-story-strip"
        role="tablist"
        aria-label={tr('Danh sách 3 cảnh filmstrip')}
        style={{
          display: 'grid',
          gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
          gap: 8
        }}
      >
        {orderedScenes.map((scene, idx) => {
          const isCurrent = idx === safeIndex
          return (
            <div
              key={scene.id}
              className={`study-stage-card${isCurrent ? ' is-active' : ''}`}
              style={{
                transition: reduceMotion ? 'none' : 'border-color 150ms ease, box-shadow 150ms ease'
              }}
            >
              <button
                type="button"
                role="tab"
                aria-selected={isCurrent}
                className="study-stage-select"
                onClick={() => goToScene(idx)}
              >
                <span className="study-stage-order">{idx + 1}</span>
                <span className="study-stage-main">
                  <span className="study-stage-title">{scene.title}</span>
                  <span className="study-stage-meta">
                    <span className="study-kind-chip">{sceneKindLabel(scene.kind)}</span>
                    <span className="study-kind-chip">{scene.node_ids.length} ID</span>
                    {scene.target_missing && (
                      <span className="study-kind-chip">{tr('Mất đích')}</span>
                    )}
                  </span>
                </span>
              </button>
              <div style={{ display: 'flex', gap: 4, justifyContent: 'flex-end' }}>
                <button
                  type="button"
                  className="study-pill-btn"
                  aria-label={tr('Chuyển cảnh {n} lên', { n: idx + 1 })}
                  disabled={idx === 0}
                  onClick={() => handleMoveScene(idx, -1)}
                >
                  ↑
                </button>
                <button
                  type="button"
                  className="study-pill-btn"
                  aria-label={tr('Chuyển cảnh {n} xuống', { n: idx + 1 })}
                  disabled={idx === orderedScenes.length - 1}
                  onClick={() => handleMoveScene(idx, 1)}
                >
                  ↓
                </button>
              </div>
            </div>
          )
        })}
      </div>

      {activeScene && (
        <article
          className="study-lesson-active-card"
          aria-label={activeScene.title}
          style={{ transition: reduceMotion ? 'none' : 'opacity 150ms ease' }}
        >
          <div className="study-lesson-active-meta">
            <strong>{activeScene.title}</strong>
            <span className="study-kind-chip">{sceneKindLabel(activeScene.kind)}</span>
            {activeScene.target_missing && (
              <span className="study-kind-chip">{tr('Thiếu đích mã nguồn')}</span>
            )}
          </div>

          <p className="study-detail-desc">{activeScene.narration}</p>

          {activeScene.target_missing && (
            <div className="study-return-bar" role="status">
              <span className="study-return-info">
                {tr('Cảnh này hiện mất đích nguồn trên đĩa hoặc đồ thị — có thể bỏ qua để đi tiếp.')}
              </span>
              {activeScene.skip_available && (
                <button type="button" className="study-return-btn" onClick={handleSkipMissingScene}>
                  {tr('Bỏ qua cảnh mất đích')}
                </button>
              )}
            </div>
          )}

          {activeSceneNodeIds.length > 0 && (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 6, alignItems: 'center' }}>
              <span className="study-muted">{tr('Tập ID neo')}:</span>
              {activeSceneNodeIds.map((nid) =>
                onOpenNode ? (
                  <button
                    key={nid}
                    type="button"
                    title={nid}
                    className="study-pill-btn mono study-story-id-pill"
                    onClick={() => onOpenNode(nid)}
                  >
                    {nid}
                  </button>
                ) : (
                  <code key={nid} title={nid} className="study-kind-chip study-story-id-pill">
                    {nid}
                  </code>
                )
              )}
            </div>
          )}

          {activeScene.closing_summary && (
            <div className="study-quiz-feedback is-correct" aria-label={tr('Điểm kết mạch cuối cảnh')}>
              <strong>{tr('Điểm kết mạch')}:</strong>{' '}
              <span>{activeScene.closing_summary}</span>
            </div>
          )}

          <div className="study-lesson-actions" style={{ display: 'flex', flexWrap: 'wrap', gap: 8 }}>
            <button
              type="button"
              className="study-pill-btn"
              disabled={safeIndex === 0}
              onClick={() => goToScene(safeIndex - 1)}
            >
              {tr('Cảnh trước')}
            </button>
            <button
              type="button"
              className="study-pill-btn"
              disabled={safeIndex >= orderedScenes.length - 1}
              onClick={() => goToScene(safeIndex + 1)}
            >
              {tr('Cảnh sau')}
            </button>
            <button
              type="button"
              className="study-note-submit"
              disabled={!canOpenSceneSource}
              title={activeSceneAnchor.file ? `${activeSceneAnchor.file}:${activeSceneAnchor.line}` : undefined}
              style={{ maxWidth: '100%', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}
              onClick={() => {
                if (activeSceneAnchor.file && canOpenSceneSource) {
                  onOpenCode(activeSceneAnchor.file, activeSceneAnchor.line)
                }
              }}
            >
              {activeSceneAnchor.file
                ? tr('Mở mã nguồn ({loc})', {
                    loc: `${activeSceneAnchor.file}:${activeSceneAnchor.line}`
                  })
                : tr('Chưa có tệp nguồn')}
            </button>
          </div>
        </article>
      )}
    </section>
  )
}
