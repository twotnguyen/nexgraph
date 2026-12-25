import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { AgentMode, ApprovalRequest } from '@nexgraph/contracts/agent-types'
import { createApprovalGate } from '../src/main/features/agent/approval'
import {
  applyInvestigationProposalWithApproval,
  canVerifyOrCloseInvestigation,
  proposeInvestigationUpdate,
  recallInvestigationsForSession,
  type InvestigationRecord,
  type InvestigationStoreAdapter,
  type SaveInvestigationInput
} from '../src/main/features/agent/investigation'

function createMemoryStore(initial: InvestigationRecord[] = []): {
  store: InvestigationStoreAdapter
  records: Map<string, InvestigationRecord>
  saveSpy: ReturnType<typeof vi.fn>
} {
  const records = new Map<string, InvestigationRecord>(initial.map((r) => [r.id, r]))
  const saveSpy = vi.fn(async (projectId: string, input: SaveInvestigationInput): Promise<InvestigationRecord> => {
    const now = Date.now()
    const id = input.id ?? `inv-${records.size + 1}`
    const prev = records.get(id)
    if (prev && input.expected_version !== undefined && input.expected_version !== prev.version) {
      throw Object.assign(new Error('Version conflict'), { status: 409, code: 'conflict' })
    }
    const nextVersion = prev ? prev.version + 1 : 1
    const next: InvestigationRecord = {
      id,
      project_id: projectId,
      title: input.title,
      status: input.status,
      version: nextVersion,
      created_at: prev?.created_at ?? now,
      updated_at: now,
      session_id: input.session_id ?? prev?.session_id ?? null,
      shared: input.shared ?? prev?.shared ?? false,
      hypothesis: input.hypothesis,
      claims: input.claims,
      questions: input.questions,
      evidence: input.evidence,
      old_content: input.old_content,
      new_content: input.new_content,
      revisions: [
        ...(prev?.revisions ?? []),
        {
          version: nextVersion,
          oldContent: input.old_content,
          newContent: input.new_content,
          updatedAt: now,
          actor: input.actor,
          note: input.note ?? null
        }
      ]
    }
    records.set(id, next)
    return next
  })

  return {
    records,
    saveSpy,
    store: {
      get: async (_pid, id) => records.get(id) ?? null,
      list: async (pid) => [...records.values()].filter((r) => r.project_id === pid),
      save: saveSpy
    }
  }
}

const tempDirs: string[] = []
function makeTempRoot(): string {
  const dir = mkdtempSync(join(tmpdir(), 'ng-inv-'))
  tempDirs.push(dir)
  return dir
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()
    if (dir) rmSync(dir, { recursive: true, force: true })
  }
})

describe('H09 investigation approval bridge & session isolation', () => {
  it('chặn hoàn toàn ghi trong chế độ Hỏi và Kế hoạch, chỉ trả gợi ý read-only', async () => {
    const { store, saveSpy } = createMemoryStore()
    const root = makeTempRoot()
    const askMock = vi.fn()
    const gate = createApprovalGate({
      root,
      sessionId: 'sess-a',
      getMode: () => 'ask',
      ask: askMock,
      preview: async () => ({ path: 'x', before: '', after: '' })
    })

    for (const mode of ['ask', 'plan'] as const) {
      const res = await applyInvestigationProposalWithApproval({
        gate,
        getMode: () => mode,
        sessionId: 'sess-a',
        store,
        proposal: {
          projectId: 'p1',
          sessionId: 'sess-a',
          title: 'Kiểm chứng order.save()',
          hypothesis: 'order.save() chưa chứng minh đã ghi danh',
          questions: [{ id: 'q1', text: 'Ghi danh chạy ở đâu?', open: true }]
        }
      })
      expect(res.ok).toBe(false)
      expect(res.written).toBe(false)
      expect(res.status).toBe('read_only_suggestion')
    }
    expect(saveSpy).not.toHaveBeenCalled()
    expect(askMock).not.toHaveBeenCalled()
  })

  it('trong chế độ Sửa bắt buộc đi qua ApprovalGate; từ chối thì giữ nguyên dữ liệu cũ, duyệt thì mới ghi', async () => {
    const existing: InvestigationRecord = {
      id: 'inv-1',
      project_id: 'p1',
      title: 'Ghi danh sau thanh toán',
      status: 'open',
      version: 1,
      created_at: 100,
      updated_at: 100,
      session_id: 'sess-a',
      shared: false,
      hypothesis: 'Bản gốc ban đầu',
      claims: [],
      questions: [{ id: 'q1', text: 'Đã gọi createEnrollment chưa?', open: true }],
      evidence: [],
      revisions: [],
      old_content: 'Bản gốc ban đầu',
      new_content: 'Bản gốc ban đầu'
    }
    const { store, records, saveSpy } = createMemoryStore([existing])
    const root = makeTempRoot()
    let mode: AgentMode = 'edit'
    const pendingReqs: ApprovalRequest[] = []
    const gate = createApprovalGate({
      root,
      sessionId: 'sess-a',
      getMode: () => mode,
      ask: (req) => { pendingReqs.push(req) },
      preview: async () => ({ path: 'x', before: '', after: '' })
    })

    // Lượt 1: người dùng từ chối duyệt -> không gọi save, bản gốc giữ nguyên
    const rejectPromise = applyInvestigationProposalWithApproval({
      gate,
      getMode: () => mode,
      sessionId: 'sess-a',
      store,
      proposal: {
        projectId: 'p1',
        sessionId: 'sess-a',
        investigationId: 'inv-1',
        title: 'Ghi danh sau thanh toán',
        hypothesis: 'Bản sửa từ Nex',
        newContent: 'Bản sửa từ Nex'
      }
    })
    await vi.waitFor(() => expect(pendingReqs).toHaveLength(1))
    gate.resolve(pendingReqs[0].id, false, 'Chưa đủ phản chứng')
    const rejected = await rejectPromise
    expect(rejected).toMatchObject({ ok: false, written: false, status: 'rejected' })
    expect(saveSpy).not.toHaveBeenCalled()
    expect(records.get('inv-1')?.version).toBe(1)
    expect(records.get('inv-1')?.new_content).toBe('Bản gốc ban đầu')

    // Lượt 2: duyệt đồng ý -> ghi bản mới với cặp old_content ↔ new_content
    const approvePromise = applyInvestigationProposalWithApproval({
      gate,
      getMode: () => mode,
      sessionId: 'sess-a',
      store,
      proposal: {
        projectId: 'p1',
        sessionId: 'sess-a',
        investigationId: 'inv-1',
        title: 'Ghi danh sau thanh toán',
        hypothesis: 'Bản sửa đã duyệt',
        newContent: 'Bản sửa đã duyệt',
        evidence: [{ id: 'ev-1', role: 'supporting', label: 'order.save()', file: 'src/orders.ts', line: 12 }]
      }
    })
    await vi.waitFor(() => expect(pendingReqs).toHaveLength(2))
    gate.resolve(pendingReqs[1].id, true)
    const approved = await approvePromise
    expect(approved.ok).toBe(true)
    if (approved.ok) {
      expect(approved.record.version).toBe(2)
      expect(approved.record.old_content).toBe('Bản gốc ban đầu')
      expect(approved.record.new_content).toBe('Bản sửa đã duyệt')
    }

    // Lượt 3: chuyển về Ask trong lúc đang chờ duyệt -> kiểm lại mode sau duyệt và chặn ghi
    const racePromise = applyInvestigationProposalWithApproval({
      gate,
      getMode: () => mode,
      sessionId: 'sess-a',
      store,
      proposal: {
        projectId: 'p1',
        sessionId: 'sess-a',
        investigationId: 'inv-1',
        title: 'Ghi danh sau thanh toán',
        newContent: 'Không được ghi khi đã đổi về Hỏi'
      }
    })
    await vi.waitFor(() => expect(pendingReqs).toHaveLength(3))
    mode = 'ask'
    gate.resolve(pendingReqs[2].id, true)
    const blocked = await racePromise
    expect(blocked).toMatchObject({ ok: false, written: false, status: 'read_only_blocked' })
    expect(records.get('inv-1')?.version).toBe(2)
  })

  it('cô lập giữa phiên A và phiên B: phiên B ở Hỏi không đọc/ghi mục riêng của phiên A', async () => {
    const privateA: InvestigationRecord = {
      id: 'inv-a',
      project_id: 'p1',
      title: 'Phản chứng riêng của phiên A',
      status: 'open',
      version: 1,
      created_at: 100,
      updated_at: 100,
      session_id: 'sess-a',
      shared: false,
      hypothesis: 'Mục riêng A',
      claims: [],
      questions: [],
      evidence: [{ id: 'e1', role: 'contradicting', label: 'Chưa gọi createEnrollment' }],
      revisions: []
    }
    const sharedRec: InvestigationRecord = {
      id: 'inv-shared',
      project_id: 'p1',
      title: 'Mục điều tra chia sẻ',
      status: 'inconclusive',
      version: 1,
      created_at: 101,
      updated_at: 101,
      session_id: 'sess-a',
      shared: true,
      hypothesis: 'Được chia sẻ công khai',
      claims: [],
      questions: [],
      evidence: [],
      revisions: []
    }
    const { store } = createMemoryStore([privateA, sharedRec])

    const bSessionRecall = await recallInvestigationsForSession(store, {
      projectId: 'p1',
      sessionId: 'sess-b',
      scope: 'session'
    })
    expect(bSessionRecall.map((r) => r.id)).toEqual(['inv-shared'])

    const bSharedRecall = await recallInvestigationsForSession(store, {
      projectId: 'p1',
      sessionId: 'sess-b',
      scope: 'shared'
    })
    expect(bSharedRecall.map((r) => r.id)).toEqual(['inv-shared'])

    const crossProposal = await proposeInvestigationUpdate({
      getMode: () => 'ask',
      sessionId: 'sess-b',
      store,
      proposal: {
        projectId: 'p1',
        sessionId: 'sess-b',
        investigationId: 'inv-a',
        title: 'Đề nghị đóng mục A',
        status: 'closed'
      }
    })
    expect(crossProposal.status).toBe('forbidden')
    expect(crossProposal.written).toBe(false)
  })

  it('không đóng verified/closed khi còn câu hỏi mở hoặc thiếu bằng chứng ủng hộ, và báo 409 giữ nháp khi xung đột version', async () => {
    expect(
      canVerifyOrCloseInvestigation({
        status: 'verified',
        questions: [{ id: 'q1', text: 'Còn mở', open: true }],
        evidence: [{ id: 'e1', role: 'supporting', label: 'ok' }]
      })
    ).toMatchObject({ ok: false })

    expect(
      canVerifyOrCloseInvestigation({
        status: 'closed',
        questions: [],
        evidence: [{ id: 'e1', role: 'contradicting', label: 'chỉ có phản chứng' }]
      })
    ).toMatchObject({ ok: false })

    const existing: InvestigationRecord = {
      id: 'inv-1',
      project_id: 'p1',
      title: 'Sổ v2',
      status: 'open',
      version: 2,
      created_at: 100,
      updated_at: 200,
      session_id: 'sess-a',
      shared: false,
      hypothesis: 'H2',
      claims: [],
      questions: [],
      evidence: [],
      revisions: []
    }
    const { store } = createMemoryStore([existing])
    const root = makeTempRoot()
    const pendingReqs: ApprovalRequest[] = []
    const gate = createApprovalGate({
      root,
      sessionId: 'sess-a',
      getMode: () => 'edit',
      ask: (req) => { pendingReqs.push(req) },
      preview: async () => ({ path: 'x', before: '', after: '' })
    })

    const conflictPromise = applyInvestigationProposalWithApproval({
      gate,
      getMode: () => 'edit',
      sessionId: 'sess-a',
      store,
      proposal: {
        projectId: 'p1',
        sessionId: 'sess-a',
        investigationId: 'inv-1',
        expectedVersion: 1,
        title: 'Sổ v2',
        newContent: 'Bản nháp mới từ v1'
      }
    })
    await vi.waitFor(() => expect(pendingReqs).toHaveLength(1))
    gate.resolve(pendingReqs[0].id, true)
    const conflictRes = await conflictPromise
    expect(conflictRes).toMatchObject({
      ok: false,
      written: false,
      status: 'conflict',
      code: 'conflict',
      draft: expect.objectContaining({ newContent: 'Bản nháp mới từ v1' })
    })
  })

  it('fail-closed: từ chối truy cập mục shared=false hoặc ghi mục shared=true khi thiếu session_id', async () => {
    const missingSessionPrivate: InvestigationRecord = {
      id: 'inv-no-sess',
      project_id: 'p1',
      title: 'Thiếu session_id',
      status: 'open',
      version: 1,
      created_at: 100,
      updated_at: 100,
      session_id: null,
      shared: false,
      hypothesis: 'H',
      claims: [],
      questions: [],
      evidence: [],
      revisions: []
    }
    const missingSessionShared: InvestigationRecord = {
      ...missingSessionPrivate,
      id: 'inv-shared-no-sess',
      shared: true
    }
    const { store } = createMemoryStore([missingSessionPrivate, missingSessionShared])

    const resPrivate = await proposeInvestigationUpdate({
      getMode: () => 'ask',
      sessionId: 'sess-a',
      store,
      proposal: {
        projectId: 'p1',
        sessionId: 'sess-a',
        investigationId: 'inv-no-sess',
        title: 'Đọc/sửa mục thiếu session'
      }
    })
    expect(resPrivate).toMatchObject({ status: 'forbidden', written: false })

    const resSharedWrite = await proposeInvestigationUpdate({
      getMode: () => 'edit',
      sessionId: 'sess-a',
      store,
      proposal: {
        projectId: 'p1',
        sessionId: 'sess-a',
        investigationId: 'inv-shared-no-sess',
        title: 'Sửa mục shared thiếu owner'
      }
    })
    expect(resSharedWrite).toMatchObject({ status: 'forbidden', written: false })
  })
})
