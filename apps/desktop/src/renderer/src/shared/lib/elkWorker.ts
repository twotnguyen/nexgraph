import ELKApi, { type ElkNode } from 'elkjs/lib/elk-api'

export type ElkLayoutRunner = (graph: ElkNode) => Promise<ElkNode>

let sharedElk: InstanceType<typeof ELKApi> | null = null

/**
 * Chạy ELK trong Web Worker dùng chung cho mọi sơ đồ (Kiến trúc, Luồng, Cơ sở dữ liệu) để không làm đơ giao diện.
 * Đặt tại `shared/lib/` nhằm giữ các `features/*` độc lập với nhau theo luật 3 tầng Desktop.
 * Worker dạng module (`electron.vite.config.ts` đặt `worker.format = 'es'`); Vite bó sẵn tệp này khi build.
 */
export const runElkLayout: ElkLayoutRunner = (graph) => {
  sharedElk ??= new ELKApi({
    workerFactory: () => new Worker(new URL('./elk.worker.ts', import.meta.url), { type: 'module' })
  })
  return sharedElk.layout(graph)
}
