import { describe, expect, it } from 'vitest'
import { collectGlobalGuards, splitRouteMiddlewares } from './apiGuards'

describe('apiGuards', () => {
  it('gom guard toàn cục theo thứ tự gặp đầu tiên, không lặp', () => {
    const routes = [
      { middlewares: ['ThrottlerGuard (global)', 'AuthGuard (global)', 'JwtGuard'] },
      { middlewares: ['AuthGuard (global)', 'RolesGuard (global)'] },
      { middlewares: [] }
    ]
    expect(collectGlobalGuards(routes)).toEqual(['ThrottlerGuard', 'AuthGuard', 'RolesGuard'])
  })

  it('tách middleware riêng khỏi guard toàn cục', () => {
    expect(splitRouteMiddlewares(['AuthGuard (global)', 'JwtGuard', 'RolesGuard (global)'])).toEqual({
      own: ['JwtGuard'],
      globalCount: 2
    })
    expect(splitRouteMiddlewares([])).toEqual({ own: [], globalCount: 0 })
  })
})
