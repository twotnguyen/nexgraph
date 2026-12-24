// @vitest-environment jsdom
import { cleanup, render, waitFor } from '@testing-library/react'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { IndexOptions, Job } from '@nexgraph/contracts/graph-types'
import { useIndexJob } from './useIndexJob'

function HookProbe({ projectId, subdir, options }: { projectId: string; subdir?: string | null; options?: IndexOptions }) {
  const { job, error } = useIndexJob(projectId, subdir, options)
  return <div data-state={job?.state ?? ''} data-error={error ? '1' : '0'} />
}

const doneJob = (project_id: string, job_id = 'job-1'): Job => ({
  job_id,
  project_id,
  state: 'done',
  files_done: 3,
  files_total: 3,
  message: null
})

afterEach(() => {
  cleanup()
  vi.restoreAllMocks()
})

describe('useIndexJob', () => {
  it('chuyển tiếp đủ includeGlobs, scopeSnapshot, whisperModel và precisionMode tới window.nexgraph.index.start', async () => {
    const start = vi.fn(async () => ({ jobId: 'job-1' }))
    const status = vi.fn(async () => doneJob('pid-1'))
    const cancel = vi.fn(async () => {})
    const onEvent = vi.fn(() => () => {})

    Object.assign(window, {
      nexgraph: {
        index: { start, status, cancel, onEvent }
      }
    })

    const scopeSnapshot = {
      filesTotal: 3,
      includedFiles: ['src/a.ts', 'src/b.ts', 'src/c.ts'],
      skippedCounts: {},
      sampleFiles: ['src/a.ts']
    }

    render(
      <HookProbe
        projectId="pid-1"
        subdir="src"
        options={{
          includeGlobs: ['src/**/*.ts'],
          exclude: ['dist/**'],
          includeDocs: false,
          whisperModel: 'base',
          precisionMode: 'scip',
          existingScipPath: 'index.scip',
          scipFallbackToStandard: true,
          scopeSnapshot
        }}
      />
    )

    await waitFor(() => expect(start).toHaveBeenCalledTimes(1))
    expect(start).toHaveBeenCalledWith('pid-1', {
      subdir: 'src',
      exclude: ['dist/**'],
      includeGlobs: ['src/**/*.ts'],
      includeDocs: false,
      whisperModel: 'base',
      precisionMode: 'scip',
      existingScipPath: 'index.scip',
      scipFallbackToStandard: true,
      scopeSnapshot
    })
  })
})
