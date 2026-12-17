/** Hậu tố engine gắn cho guard/middleware toàn cục (NestJS `APP_GUARD`, `useGlobalGuards`). */
export const GLOBAL_GUARD_SUFFIX = ' (global)'

export function isGlobalGuard(name: string): boolean {
  return name.endsWith(GLOBAL_GUARD_SUFFIX)
}

export function stripGlobalSuffix(name: string): string {
  return isGlobalGuard(name) ? name.slice(0, -GLOBAL_GUARD_SUFFIX.length) : name
}

/** Guard toàn cục xuất hiện trong ít nhất một route, giữ thứ tự gặp đầu tiên, bỏ hậu tố. */
export function collectGlobalGuards(routes: ReadonlyArray<{ middlewares: readonly string[] }>): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const route of routes) {
    for (const mw of route.middlewares) {
      if (!isGlobalGuard(mw)) continue
      const name = stripGlobalSuffix(mw)
      if (seen.has(name)) continue
      seen.add(name)
      out.push(name)
    }
  }
  return out
}

/** Middleware riêng của route (đã bỏ guard toàn cục) + số guard toàn cục áp lên route. */
export function splitRouteMiddlewares(middlewares: readonly string[]): { own: string[]; globalCount: number } {
  const own: string[] = []
  let globalCount = 0
  for (const mw of middlewares) {
    if (isGlobalGuard(mw)) globalCount += 1
    else own.push(mw)
  }
  return { own, globalCount }
}
