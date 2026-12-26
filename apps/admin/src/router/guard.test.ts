import { readFileSync } from 'node:fs'
import { resolve } from 'node:path'
import { describe, expect, it } from 'vitest'
import { resolveRouteDecision, type RouteDecisionInput } from './guard'

/**
 * 守卫里最要紧的三条规则，在抽成纯函数之前只能靠「跑起整个 router」验证，
 * 实际等于没人验证：
 * 1) 拿得到凭据但不是 admin —— 必须清掉凭据回登录页；
 * 2) 没有该路由要求的角色 —— 去 403，但凭据要保留；
 * 3) 已登录的人访问白名单路径 —— 不能被困在登录页。
 */

const whiteList = ['/login']

function input(overrides: Partial<RouteDecisionInput> = {}): RouteDecisionInput {
  return {
    hasSession: true,
    roles: ['admin'],
    to: { path: '/browsers', fullPath: '/browsers', meta: {} },
    from: { fullPath: '/welcome', name: 'Welcome' },
    whiteList,
    hideHome: false,
    hasLoadedMenus: true,
    ...overrides,
  }
}

describe('router guard decision', () => {
  it('sends an anonymous visitor to /login and clears stale credentials', () => {
    expect(
      resolveRouteDecision(input({ hasSession: false, roles: undefined, to: { path: '/browsers', fullPath: '/browsers' } })),
    ).toEqual({ kind: 'redirect', path: '/login', clearSession: true })
  })

  it('lets an anonymous visitor reach /login', () => {
    expect(
      resolveRouteDecision(input({ hasSession: false, roles: undefined, to: { path: '/login', fullPath: '/login' } })),
    ).toEqual({ kind: 'allow' })
  })

  it('lets an anonymous visitor reach any other whitelisted path', () => {
    expect(
      resolveRouteDecision(
        input({
          hasSession: false,
          roles: undefined,
          to: { path: '/health', fullPath: '/health' },
          whiteList: ['/login', '/health'],
        }),
      ),
    ).toEqual({ kind: 'allow' })
  })

  it('clears the session of a logged-in user who is not an admin', () => {
    // 这条是安全底线：拿到 token 的普通用户不许继续浏览后台
    expect(resolveRouteDecision(input({ roles: ['user'] }))).toEqual({
      kind: 'redirect',
      path: '/login',
      clearSession: true,
    })
  })

  it('treats a missing role list as not-an-admin', () => {
    expect(resolveRouteDecision(input({ roles: undefined }))).toEqual({
      kind: 'redirect',
      path: '/login',
      clearSession: true,
    })
  })

  it('keeps the session but goes to 403 when the route needs another role', () => {
    expect(
      resolveRouteDecision(input({ roles: ['admin', 'auditor'], to: { path: '/x', fullPath: '/x', meta: { roles: ['owner'] } } })),
    ).toEqual({ kind: 'redirect', path: '/error/403', clearSession: false })
  })

  it('allows a route whose required role intersects the user roles', () => {
    expect(
      resolveRouteDecision(input({ to: { path: '/x', fullPath: '/x', meta: { roles: ['admin', 'owner'] } } })),
    ).toEqual({ kind: 'allow' })
  })

  it('allows routes without a role requirement', () => {
    expect(resolveRouteDecision(input())).toEqual({ kind: 'allow' })
  })

  it('sends /welcome to 404 when the home page is hidden, without also calling next()', () => {
    // 原实现这一支没有 return，会连续 next 两次；抽出来时一并修掉
    expect(
      resolveRouteDecision(input({ hideHome: true, to: { path: '/welcome', fullPath: '/welcome' } })),
    ).toEqual({ kind: 'redirect', path: '/error/404', clearSession: false })
  })

  it('ignores the hidden-home rule for anonymous visitors', () => {
    expect(
      resolveRouteDecision(
        input({ hasSession: false, roles: undefined, hideHome: true, to: { path: '/welcome', fullPath: '/welcome' } }),
      ),
    ).toEqual({ kind: 'redirect', path: '/login', clearSession: true })
  })

  it('bootstraps dynamic routes on a refresh before menus are loaded', () => {
    expect(
      resolveRouteDecision(input({ from: { fullPath: '/' }, hasLoadedMenus: false })),
    ).toEqual({ kind: 'bootstrap' })
  })

  it('does not bootstrap on a refresh once menus are loaded', () => {
    expect(resolveRouteDecision(input({ from: { fullPath: '/' } }))).toEqual({ kind: 'allow' })
  })

  it('does not bootstrap on the login page', () => {
    expect(
      resolveRouteDecision(
        input({ from: { fullPath: '/' }, hasLoadedMenus: false, to: { path: '/login', fullPath: '/login' } }),
      ),
    ).toEqual({ kind: 'stay', path: '/' })
  })

  it('keeps a logged-in user on the current page instead of showing the login page', () => {
    expect(
      resolveRouteDecision(input({ from: { fullPath: '/browsers', name: 'Browsers' }, to: { path: '/login', fullPath: '/login' } })),
    ).toEqual({ kind: 'stay', path: '/browsers' })
  })

  it('opens an external link only for an admin, after the role checks', () => {
    const external = { path: '/https://example.com', fullPath: '/https://example.com', meta: {} }
    expect(resolveRouteDecision(input({ to: external, externalLink: true }))).toEqual({ kind: 'external' })
    // 非 admin 点外链：仍要先清凭据回登录页，不能借外链绕过
    expect(resolveRouteDecision(input({ roles: ['user'], to: external, externalLink: true })))
      .toEqual({ kind: 'redirect', path: '/login', clearSession: true })
    // 缺少路由要求的角色：去 403
    expect(resolveRouteDecision(input({ to: { ...external, meta: { roles: ['super'] } }, externalLink: true })))
      .toEqual({ kind: 'redirect', path: '/error/403', clearSession: false })
  })

  it('is actually wired into the router', () => {
    // 纯函数测的是规则本身；这条防「抽出来却忘了在守卫里用」——否则规则全绿、线上仍是老逻辑
    const source = readFileSync(resolve(process.cwd(), 'src/router/index.ts'), 'utf8')
    expect(source).toContain('resolveRouteDecision(')
    expect(source).toContain('apply(decide(')
  })
})
