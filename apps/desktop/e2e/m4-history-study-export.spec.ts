import { expect, test } from '@playwright/test'
import { execFileSync } from 'node:child_process'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { launchApp, openAndIndexProject } from './helpers'

function gitCommitAs(cwd: string, authorName: string, authorEmail: string, message: string): void {
  execFileSync('git', ['add', '.'], { cwd, stdio: 'pipe' })
  execFileSync(
    'git',
    ['-c', `user.name=${authorName}`, '-c', `user.email=${authorEmail}`, 'commit', '-m', message],
    { cwd, stdio: 'pipe' }
  )
}

function writeProjectFile(projectDir: string, rel: string, text: string): void {
  const target = join(projectDir, rel)
  mkdirSync(dirname(target), { recursive: true })
  writeFileSync(target, text, 'utf8')
}

// biome-ignore lint/correctness/noEmptyPattern: Playwright yêu cầu destructuring ở tham số đầu.
test('[E2E-M4-HISTORY-STUDY-EXPORT] Lịch sử Git, Học dự án và Xuất gói báo cáo tổng hợp hoạt động end-to-end', { tag: '@observation' }, async ({}) => {
  const exportDir = mkdtempSync(join(tmpdir(), 'ng-e2e-m4-export-'))
  const session = await launchApp({
    projectName: 'm4-history-study-demo',
    initGit: true,
    env: {
      NEXGRAPH_EXPORT_ROOT: exportDir
    },
    fixture: {
      'app.py': [
        '"""Điểm vào chính."""',
        'from service import OrderService',
        '',
        'def main():',
        '    return OrderService().create_order({"item": "book"})',
        ''
      ].join('\n'),
      'service.py': [
        '"""Dịch vụ xử lý đơn hàng."""',
        'from repo import save_order',
        '',
        'class OrderService:',
        '    def create_order(self, payload):',
        '        return save_order(payload)',
        ''
      ].join('\n'),
      'repo.py': [
        '"""Kho dữ liệu đơn hàng."""',
        '',
        'def save_order(payload):',
        '    return {"saved": True, "payload": payload}',
        ''
      ].join('\n')
    }
  })

  try {
    // Tạo commit thứ 2 để có >= 2 commit, hotspot và bus factor thực tế trước khi lập chỉ mục.
    writeProjectFile(
      session.projectDir,
      'service.py',
      [
        '"""Dịch vụ xử lý đơn hàng (v2)."""',
        'from repo import save_order',
        '',
        'class OrderService:',
        '    def create_order(self, payload):',
        '        if not payload:',
        '            return {"saved": False}',
        '        return save_order(payload)',
        ''
      ].join('\n')
    )
    writeProjectFile(
      session.projectDir,
      'schema.sql',
      'CREATE TABLE public.orders (id integer PRIMARY KEY, status text NOT NULL);\n'
    )
    gitCommitAs(session.projectDir, 'Bob Reviewer', 'bob@nexgraph.local', 'feat: validate order payload and add schema')

    await openAndIndexProject(session)
    const { page } = session

    const workspaceTabs = page.getByRole('tablist', { name: 'Các thẻ không gian làm việc' })
    await expect(workspaceTabs).toBeVisible({ timeout: 30_000 })

    // 1. Thẻ Lịch sử: Timeline (>= 2 commit), Heatmap Hotspot, Bus Factor & Ghim vào Báo cáo
    await workspaceTabs.getByRole('tab', { name: 'Lịch sử', exact: true }).click()
    await expect(workspaceTabs.getByRole('tab', { name: 'Lịch sử', exact: true })).toHaveAttribute('aria-selected', 'true')

    const historyPanel = page.getByRole('tabpanel', { name: 'Lịch sử' })
    const timelineSection = historyPanel.getByRole('region', { name: 'Timeline Commit' })
    await expect(timelineSection).toBeVisible({ timeout: 30_000 })
    await expect(timelineSection).toContainText('feat: validate order payload and add schema')
    await expect(timelineSection).toContainText('init fixture')

    await historyPanel.getByRole('tab', { name: /Heatmap Hotspot/ }).click()
    const hotspotsSection = historyPanel.getByRole('region', { name: 'Heatmap Hotspot' })
    await expect(hotspotsSection).toBeVisible({ timeout: 15_000 })
    await expect(hotspotsSection).toContainText('service.py')

    await historyPanel.getByRole('tab', { name: /Bus Factor & Sở hữu/ }).click()
    const busSection = historyPanel.getByRole('region', { name: 'Bus Factor & Sở hữu' })
    await expect(busSection).toBeVisible({ timeout: 15_000 })
    await expect(busSection.locator('.history-bus-card').first()).toBeVisible()

    // Ghim Lịch sử Git vào Báo cáo
    await historyPanel.getByRole('button', { name: 'Ghim vào Báo cáo' }).click()
    await expect(historyPanel.getByRole('button', { name: 'Đã ghim vào Báo cáo' })).toBeVisible({ timeout: 10_000 })

    // 2. Thẻ Học dự án: Lộ trình 5 chặng, Quiz, Cập nhật tiến độ & Bảng thuật ngữ
    await workspaceTabs.getByRole('tab', { name: 'Học dự án', exact: true }).click()
    await expect(workspaceTabs.getByRole('tab', { name: 'Học dự án', exact: true })).toHaveAttribute('aria-selected', 'true')

    const studyPanel = page.getByRole('tabpanel', { name: 'Học dự án' })
    await expect(studyPanel.getByRole('progressbar', { name: 'Tiến độ hiểu dự án' })).toBeVisible({ timeout: 30_000 })
    await expect(studyPanel.getByText('Đã hiểu 0%')).toBeVisible()

    // Trả lời quiz trong chặng đang chọn
    const firstQuizChoice = studyPanel.locator('.study-quiz-choice').first()
    await expect(firstQuizChoice).toBeVisible({ timeout: 15_000 })
    await firstQuizChoice.click()
    await expect(studyPanel.locator('.study-quiz-feedback').first()).toBeVisible()

    // Đánh dấu chặng đầu tiên là Đã hiểu -> tiến độ tăng lên 20%
    const firstStageGroup = studyPanel.getByRole('group', { name: /Trạng thái chặng/ }).first()
    await firstStageGroup.getByRole('button', { name: 'Đã hiểu' }).click()
    await expect(studyPanel.getByText('Đã hiểu 20%')).toBeVisible({ timeout: 10_000 })

    // Chuyển sang Bảng thuật ngữ
    await studyPanel.getByRole('tab', { name: /Bảng thuật ngữ/ }).click()
    const glossarySection = studyPanel.getByRole('region', { name: 'Bảng thuật ngữ' })
    await expect(glossarySection).toBeVisible({ timeout: 15_000 })
    await expect(glossarySection).toContainText('OrderService')

    // 3. Thẻ Báo cáo -> PinnedReportBundle -> Xuất gói báo cáo HTML / DOCX / PDF
    await workspaceTabs.getByRole('tab', { name: 'Báo cáo', exact: true }).click()
    await expect(workspaceTabs.getByRole('tab', { name: 'Báo cáo', exact: true })).toHaveAttribute('aria-selected', 'true')

    const reportPanel = page.getByRole('tabpanel', { name: 'Báo cáo' })
    const pinnedBundle = reportPanel.getByRole('region', { name: 'Gói báo cáo tổng hợp đã ghim' })
    await expect(pinnedBundle).toBeVisible({ timeout: 30_000 })
    await expect(pinnedBundle).toContainText('Lịch sử Git')

    await pinnedBundle.getByRole('button', { name: /Xuất HTML/ }).click()
    await expect(pinnedBundle.getByRole('status')).toContainText('HTML', { timeout: 20_000 })

    await pinnedBundle.getByRole('button', { name: /Xuất Word \(DOCX\)/ }).click()
    await expect(pinnedBundle.getByRole('status')).toContainText('DOCX', { timeout: 20_000 })

    await pinnedBundle.getByRole('button', { name: /Xuất PDF/ }).click()
    await expect(pinnedBundle.getByRole('status')).toContainText('PDF', { timeout: 30_000 })

    const exportedFiles = readdirSync(exportDir)
    expect(exportedFiles.some((f) => f.endsWith('.html'))).toBe(true)
    expect(exportedFiles.some((f) => f.endsWith('.docx'))).toBe(true)
    expect(exportedFiles.some((f) => f.endsWith('.pdf'))).toBe(true)
    for (const file of exportedFiles) {
      const full = join(exportDir, file)
      expect(existsSync(full)).toBe(true)
      expect(statSync(full).size).toBeGreaterThan(0)
    }
  } finally {
    await session.close()
    rmSync(exportDir, { recursive: true, force: true })
  }
})
