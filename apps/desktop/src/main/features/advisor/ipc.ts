import { app } from 'electron'
import type { AdvisorAnalyzeOptions, UpgradeStatus } from '@nexgraph/contracts/advisor-types'
import type { IpcContext } from '../../platform/ipc-context'
import { requireAiConsent } from '../agent/ipc'
import { AdvisorService } from './service'

/** Kênh IPC cho AI Upgrade Advisor: báo cáo nền offline, tổng hợp AI có consent, hủy và lưu trạng thái gợi ý. */
export function registerAdvisorIpc(ctx: IpcContext): void {
  const { on, api, rootOf } = ctx
  const service = new AdvisorService({
    userDataDir: () => app.getPath('userData'),
    api,
    requireConsent: async (pid: string) => {
      const { accounts, modelLabel } = await requireAiConsent(ctx, pid)
      return {
        modelLabel,
        generateOneShot: (req) => accounts.generateOneShot({ system: req.system, user: req.user, signal: req.signal })
      }
    }
  })

  ctx.onProjectRemove((pid) => {
    service.cancel(pid)
  })

  on('advisor:get', async (pid: string, opts?: { scope?: string; lang?: 'vi' | 'en' }) => {
    await rootOf(pid)
    return service.getReport(pid, opts)
  })

  on('advisor:analyze', async (pid: string, opts?: AdvisorAnalyzeOptions) => {
    await rootOf(pid)
    return service.analyzeWithAi(pid, opts)
  })

  on('advisor:cancel', async (pid: string) => {
    service.cancel(pid)
  })

  on('advisor:set-status', async (pid: string, suggestionId: string, status: UpgradeStatus, opts?: { scope?: string; lang?: 'vi' | 'en' }) => {
    await rootOf(pid)
    return service.setStatus(pid, suggestionId, status, opts)
  })
}
