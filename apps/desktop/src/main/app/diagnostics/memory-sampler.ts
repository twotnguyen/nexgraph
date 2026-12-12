/** Lấy mẫu bộ nhớ tiến trình main theo chu kỳ (W4.3): nhẫn nhỏ trong RAM, timer unref không giữ app sống. */

export interface MemorySample {
  at: number
  rssMb: number
  heapUsedMb: number
}

const toMb = (bytes: number): number => Math.round((bytes / 1024 / 1024) * 10) / 10

export class MemorySampler {
  private samples: MemorySample[] = []
  private timer: NodeJS.Timeout | null = null

  constructor(private readonly deps: {
    sample?: () => { rss: number; heapUsed: number }
    now?: () => number
    maxSamples?: number
  } = {}) {}

  take(): MemorySample {
    const raw = this.deps.sample?.() ?? process.memoryUsage()
    const sample: MemorySample = {
      at: this.deps.now?.() ?? Date.now(),
      rssMb: toMb(raw.rss),
      heapUsedMb: toMb(raw.heapUsed)
    }
    this.samples.push(sample)
    const max = this.deps.maxSamples ?? 120
    if (this.samples.length > max) this.samples.splice(0, this.samples.length - max)
    return sample
  }

  /** Bắt đầu lấy mẫu; trả hàm dừng. Gọi start khi đang chạy là no-op (trả cùng hàm dừng hiện tại). */
  start(intervalMs = 30_000, onSample?: (sample: MemorySample) => void): () => void {
    if (this.timer) return () => this.stop()
    this.timer = setInterval(() => {
      const sample = this.take()
      onSample?.(sample)
    }, intervalMs)
    this.timer.unref?.()
    return () => this.stop()
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
  }

  get history(): readonly MemorySample[] {
    return this.samples
  }

  peakRssMb(): number {
    return this.samples.reduce((max, s) => Math.max(max, s.rssMb), 0)
  }
}

/** Singleton tiến trình main. */
export const memorySampler = new MemorySampler()
