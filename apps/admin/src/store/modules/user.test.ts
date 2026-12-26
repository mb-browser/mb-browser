// @vitest-environment happy-dom
import { setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * user store 管登录/登出/刷新 token 的编排。这里守三条容易悄悄退化的行为：
 * 1) 登出无论服务端接口成败都要清干净本地会话（离线也能退出）；
 * 2) 登录失败不许写 token；
 * 3) 刷新 token 返回「2xx 但不是成功体」时不能当成成功。
 */

const api = vi.hoisted(() => ({
  getLogin: vi.fn(),
  logoutApi: vi.fn(),
  refreshTokenApi: vi.fn(),
}))

vi.mock('@/api/user', () => api)

const oauthApi = vi.hoisted(() => ({
  oauthExchangeApi: vi.fn(),
}))

vi.mock('@/api/oauth', () => oauthApi)

const auth = vi.hoisted(() => ({
  setToken: vi.fn(),
  removeToken: vi.fn(),
  userKey: 'user-info',
}))

vi.mock('@/utils/auth', () => ({
  ...auth,
  TokenKey: 'authorized-token',
  multipleTabsKey: 'multiple-tabs',
}))

const session = vi.hoisted(() => ({
  resetSessionExpiry: vi.fn(),
  handleSessionExpired: vi.fn(),
}))

vi.mock('@/utils/session-expiry', () => session)

const routerMock = vi.hoisted(() => ({
  router: { push: vi.fn(), currentRoute: { value: {} }, options: { routes: [] } },
  resetRouter: vi.fn(),
  constantMenus: [] as unknown[],
}))

vi.mock('@/router', () => routerMock)

vi.mock('@/config', () => ({
  getConfig: () => ({}),
  responsiveStorageNameSpace: () => 'mb-admin-',
}))

vi.mock('@/layout/types', () => ({
  routerArrays: [{ path: '/welcome', name: 'Welcome', meta: { title: '首页' } }],
}))

vi.mock('@pureadmin/utils', async importOriginal => {
  const actual = await importOriginal<typeof import('@pureadmin/utils')>()
  return {
    ...actual,
    storageLocal: () => ({
      getItem: () => undefined,
      setItem: () => undefined,
      removeItem: () => undefined,
    }),
  }
})

const { useUserStore } = await import('./user')
const { useMultiTagsStore } = await import('./multiTags')
const { store: pinia } = await import('@/store')

describe('user store', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    setActivePinia(pinia)
    useUserStore(pinia).$reset()
    useMultiTagsStore(pinia).$reset()
  })

  it('clears local session, resets tags and routes to /login on logout', () => {
    const store = useUserStore(pinia)
    store.username = 'admin'
    store.roles = ['admin']
    store.permissions = ['browser:read']

    store.logOut()

    expect(store.username).toBe('')
    expect(store.roles).toEqual([])
    expect(store.permissions).toEqual([])
    expect(auth.removeToken).toHaveBeenCalledOnce()
    expect(routerMock.resetRouter).toHaveBeenCalledOnce()
    expect(routerMock.router.push).toHaveBeenCalledWith('/login')
    expect(useMultiTagsStore(pinia).multiTags).toEqual([
      { path: '/welcome', name: 'Welcome', meta: { title: '首页' } },
    ])
  })

  it('revokes the server session and still logs out locally', async () => {
    api.logoutApi.mockResolvedValue({ success: true })

    await useUserStore(pinia).logOutWithServer()

    expect(api.logoutApi).toHaveBeenCalledOnce()
    expect(auth.removeToken).toHaveBeenCalledOnce()
    expect(routerMock.router.push).toHaveBeenCalledWith('/login')
  })

  it('logs out locally even when the revoke call fails', async () => {
    api.logoutApi.mockRejectedValue(new Error('offline'))

    await expect(useUserStore(pinia).logOutWithServer()).resolves.toBeUndefined()

    expect(auth.removeToken).toHaveBeenCalledOnce()
    expect(routerMock.router.push).toHaveBeenCalledWith('/login')
  })

  it('stores the token only for a successful login', async () => {
    const ok = { success: true, data: { accessToken: 'a' } }
    api.getLogin.mockResolvedValueOnce(ok)

    await expect(useUserStore(pinia).loginByUsername({ username: 'admin' })).resolves.toBe(ok)
    expect(auth.setToken).toHaveBeenCalledWith(ok.data)
    expect(session.resetSessionExpiry).toHaveBeenCalledOnce()

    api.getLogin.mockResolvedValueOnce({ success: false, message: 'bad password' })
    await useUserStore(pinia).loginByUsername({ username: 'admin' })
    expect(auth.setToken).toHaveBeenCalledOnce()
  })

  it('propagates a failed login request without touching the token', async () => {
    api.getLogin.mockRejectedValueOnce(new Error('network'))

    await expect(useUserStore(pinia).loginByUsername({ username: 'admin' })).rejects.toThrow(
      'network',
    )
    expect(auth.setToken).not.toHaveBeenCalled()
    expect(session.resetSessionExpiry).not.toHaveBeenCalled()
  })

  it('stores the token only for a successful OAuth code exchange', async () => {
    const ok = { success: true, data: { accessToken: 'gh' } }
    oauthApi.oauthExchangeApi.mockResolvedValueOnce(ok)

    await expect(useUserStore(pinia).loginByOAuthCode({ code: 'c', codeVerifier: 'v' })).resolves.toBe(ok)
    expect(oauthApi.oauthExchangeApi).toHaveBeenCalledWith({ code: 'c', codeVerifier: 'v' })
    expect(auth.setToken).toHaveBeenCalledWith(ok.data)
    expect(session.resetSessionExpiry).toHaveBeenCalledOnce()

    oauthApi.oauthExchangeApi.mockResolvedValueOnce({ success: false, code: 'account_pending', data: null })
    await useUserStore(pinia).loginByOAuthCode({ code: 'c', codeVerifier: 'v' })
    expect(auth.setToken).toHaveBeenCalledOnce()
  })

  it('refreshes the token only on a successful body', async () => {
    const store = useUserStore(pinia)

    api.refreshTokenApi.mockResolvedValueOnce({
      success: true,
      data: { accessToken: 'new-token' },
    })
    await store.handRefreshToken({ refreshToken: 'r' })
    expect(auth.setToken).toHaveBeenCalledWith({ accessToken: 'new-token' })

    const body = { success: false }
    api.refreshTokenApi.mockResolvedValueOnce(body)
    await expect(store.handRefreshToken({ refreshToken: 'r' })).resolves.toBe(body)
    expect(auth.setToken).toHaveBeenCalledOnce()
  })

  it('coerces the remember-me days to a number', () => {
    const store = useUserStore(pinia)
    store.SET_LOGINDAY('3' as unknown as number)
    expect(store.loginDay).toBe(3)
  })
})
