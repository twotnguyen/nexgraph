import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from 'react'
import type { ProjectSummary } from '@nexgraph/contracts/graph-types'
import type { GraphPagesStatus } from '@nexgraph/contracts/graph-pages'
import { withdrawNotification } from '../../../shared/ui/NotificationCenter'
import { errorMsg } from '../../../shared/lib/errorText'
import { msg, msgId, msgText, type Message, type Msg } from '../../../shared/lib/messages'
import { WATCH_ERROR_KEY, type InitialTab, type Tab } from './types'

interface UseWorkspaceProjectOptions {
  project: ProjectSummary
  initialTab?: InitialTab
  tab: Tab
  setTab: Dispatch<SetStateAction<Tab>>
  setFeedback: (message: Message | null) => void
  setFeedbackText: Dispatch<SetStateAction<Message | null>>
  onGraphUpdated: () => void
}

/**
 * Theo dõi vòng đời dự án trong Không gian làm việc: watch thư mục, sự kiện `graph_updated`,
 * trạng thái Pull request và các trang đồ thị nhúng (`.nexgraph/`).
 */
export function useWorkspaceProject({
  project,
  initialTab,
  tab,
  setTab,
  setFeedback,
  setFeedbackText,
  onGraphUpdated
}: UseWorkspaceProjectOptions) {
  const [revision, setRevision] = useState(0)
  const [pagesSeq, setPagesSeq] = useState(0)
  const [prsAvailable, setPrsAvailable] = useState(false)
  const [pagesStatus, setPagesStatus] = useState<GraphPagesStatus | null>(null)
  const pagesAutoOpened = useRef<string | null>(null)
  const onGraphUpdatedRef = useRef(onGraphUpdated)
  onGraphUpdatedRef.current = onGraphUpdated

  // Theo dõi thư mục khi đang xem project; tắt khi rời đi để không giữ tay cầm tệp. Rời đi cũng đóng phiên agent.
  useEffect(() => {
    void project.path
    let current = true
    // M3 (review #51): giữ dữ liệu lỗi (chi tiết), không giữ câu đã dịch — đổi ngôn ngữ giữa lỗi và
    // lúc khôi phục vẫn so/thu hồi đúng.
    let lastWatchError: { error: string } | null = null
    const watchMessage = (error: string): Msg => msg(WATCH_ERROR_KEY, { error })
    // UI-REFRESH-ERR: refresh nền lỗi phải hiện thông báo riêng (main đã lọc lỗi lặp), không chỉ cảnh báo graph cũ.
    const offWatchError = window.nexgraph.watch.onError((failure) => {
      if (!current || failure.projectId !== project.project_id) return
      // Câu lỗi của engine thường đã có dấu chấm cuối: bỏ để không thành ".." trong câu ghép.
      const detail = failure.message.trim().replace(/\.+$/, '')
      if (lastWatchError?.error === detail) return
      lastWatchError = { error: detail }
      setFeedback(watchMessage(detail))
    })
    // UI-REFRESH-ERR M2: refresh nền chạy được trở lại thì gỡ cảnh báo cũ (toast + mục trung tâm thông báo).
    const offWatchRecovered = window.nexgraph.watch.onRecovered((projectId) => {
      if (!current || projectId !== project.project_id || !lastWatchError) return
      const message = watchMessage(lastWatchError.error)
      const id = msgId(message)
      lastWatchError = null
      withdrawNotification(msgText(message), id ?? undefined)
      setFeedbackText((previous) => (msgId(previous) === id ? null : previous))
    })
    void window.nexgraph.watch.start(project.project_id).catch((error: unknown) => {
      if (current) setFeedback(msg('Không theo dõi được thay đổi của tệp. {error}', { error: errorMsg(error) }))
    })
    return () => {
      current = false
      offWatchError()
      offWatchRecovered()
      void window.nexgraph.watch.stop(project.project_id).catch(() => {})
      // Trong extension, trợ lý sống ở view riêng của nền nên rời màn này không đóng phiên của nó.
      if (!window.nexgraph.host) void window.nexgraph.agent.close(project.project_id).catch(() => {})
    }
  }, [project.project_id, project.path, setFeedback, setFeedbackText])

  // Tab Pull request chỉ hiện khi có remote GitHub và `gh` đã đăng nhập.
  useEffect(() => {
    let alive = true
    setPrsAvailable(false)
    window.nexgraph.prs.status(project.project_id).then((s) => alive && setPrsAvailable(s.available)).catch(() => {})
    return () => { alive = false }
  }, [project.project_id])

  // Trang Đồ thị/Cây/Luồng gọi trong <root>/.nexgraph/: có tệp mới hiện thẻ, không có thì giữ
  // nguyên giao diện cũ (R-N3). Dò lại khi đồ thị cập nhật vì pipeline có thể vừa ghi thêm trang.
  useEffect(() => {
    void revision
    void pagesSeq
    let alive = true
    const api = window.nexgraph.graphPages
    if (!api) {
      setPagesStatus(null)
      return
    }
    api.status(project.project_id).then((status) => { if (alive) setPagesStatus(status) }).catch(() => { if (alive) setPagesStatus(null) })
    return () => { alive = false }
  }, [project.project_id, revision, pagesSeq])

  // F3: mốc bộ trang cũ cũng cần mở thẻ để báo chưa sẵn sàng, dù chưa có tệp nào được công bố.
  const hasGraphifyPages = !!pagesStatus && (pagesStatus.graph || pagesStatus.tree || pagesStatus.callflow !== null || pagesStatus.stale === true)
  const hasPages = hasGraphifyPages || ((pagesStatus?.nexDiagrams?.length ?? 0) > 0)

  // Mặc định mở trang đồ thị khi dự án có (brief N1-D1); chỉ khi người dùng chưa đi đâu khác.
  // Rời thẻ Kiến trúc lần nào là coi như đã chọn: trạng thái trang về muộn không được kéo người dùng
  // khỏi Kiến trúc khi họ tự quay lại (smoke bộ cài: Bản đồ → Kiến trúc bị chuyển sang Sơ đồ).
  useEffect(() => {
    if (tab !== 'arch') pagesAutoOpened.current = project.project_id
  }, [tab, project.project_id])

  useEffect(() => {
    if (!hasGraphifyPages || initialTab || pagesAutoOpened.current === project.project_id || tab !== 'arch') return
    pagesAutoOpened.current = project.project_id
    setTab('pages')
  }, [hasGraphifyPages, initialTab, project.project_id, tab, setTab])

  // Trang biến mất (đổi dự án, xoá .nexgraph) thì rơi về thẻ mặc định, không báo lỗi.
  useEffect(() => {
    if (tab === 'pages' && pagesStatus && !hasPages) setTab('arch')
  }, [tab, pagesStatus, hasPages, setTab])

  useEffect(() => window.nexgraph.index.onEvent((event) => {
    if (event.type !== 'graph_updated' || event.project_id !== project.project_id) return
    setRevision((value) => value + 1)
    onGraphUpdatedRef.current()
  }), [project.project_id])

  const markPagesManuallyChosen = useCallback(() => {
    pagesAutoOpened.current = project.project_id
  }, [project.project_id])

  const refreshPagesStatus = useCallback(() => {
    setPagesSeq((value) => value + 1)
  }, [])

  return {
    revision,
    prsAvailable,
    pagesStatus,
    hasPages,
    markPagesManuallyChosen,
    refreshPagesStatus
  }
}
