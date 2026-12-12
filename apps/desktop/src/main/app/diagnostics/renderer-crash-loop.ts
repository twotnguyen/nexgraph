/**
 * Phát hiện renderer chết lặp theo cửa sổ thời gian (W4.3): quá ngưỡng trong một phút thì main
 * dừng lại và hỏi người dùng thay vì để cửa sổ tự reload vào vòng chết.
 */
export class RendererCrashLoop {
  private hits: number[] = []

  constructor(private readonly opts: { windowMs?: number; threshold?: number; now?: () => number } = {}) {}

  private now(): number {
    return this.opts.now?.() ?? Date.now()
  }

  private prune(): void {
    const windowMs = this.opts.windowMs ?? 60_000
    const cutoff = this.now() - windowMs
    this.hits = this.hits.filter((t) => t > cutoff)
  }

  /** Ghi một lần chết; true khi đã đạt ngưỡng trong cửa sổ hiện tại (kể cả lần này). */
  record(): boolean {
    this.hits.push(this.now())
    this.prune()
    return this.hits.length >= (this.opts.threshold ?? 3)
  }

  /** Số lần chết còn trong cửa sổ hiện tại. */
  get count(): number {
    this.prune()
    return this.hits.length
  }

  reset(): void {
    this.hits = []
  }
}

/** Singleton tiến trình main: mọi cửa sổ dùng chung bộ đếm (vòng chết là bệnh của app, không phải một cửa sổ). */
export const rendererCrashLoop = new RendererCrashLoop()
