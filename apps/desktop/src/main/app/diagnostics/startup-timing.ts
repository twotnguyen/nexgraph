/**
 * Đo các mốc khởi động của main process (W4.3): mốc đầu tiên thắng, mọi mốc khác biểu diễn
 * theo mili giây tương đối của mốc đầu — đủ để đối chiếu thời gian tới cửa sổ đầu tiên/engine sẵn sàng.
 */
export class StartupTiming {
  private readonly marks = new Map<string, number>()
  private origin: number | null = null

  constructor(private readonly now: () => number = () => performance.now()) {}

  mark(name: string): void {
    if (this.marks.has(name)) return
    const t = this.now()
    if (this.origin === null) this.origin = t
    this.marks.set(name, t)
  }

  /** Mốc tuyệt đối theo đồng hồ đã tiêm; null khi chưa đánh dấu. */
  at(name: string): number | null {
    return this.marks.get(name) ?? null
  }

  /** Khoảng giữa hai mốc; null khi thiếu một trong hai. */
  span(from: string, to: string): number | null {
    const a = this.marks.get(from)
    const b = this.marks.get(to)
    return a === undefined || b === undefined ? null : Math.round((b - a) * 10) / 10
  }

  /** Mọi mốc theo mili giây kể từ mốc đầu tiên, làm tròn 0,1ms. */
  summary(): { marks: Record<string, number> } {
    const marks: Record<string, number> = {}
    if (this.origin === null) return { marks }
    for (const [name, t] of this.marks) marks[name] = Math.round((t - this.origin) * 10) / 10
    return { marks }
  }
}

/** Singleton dùng chung cho tiến trình main; mốc đầu (lúc nạp module) là gốc thời gian. */
export const startupTiming = new StartupTiming()
startupTiming.mark('process-start')
