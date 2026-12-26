// @vitest-environment happy-dom
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * auth.ts 是 admin 的会话基座：token 存在哪、登录标记 cookie 带什么属性、
 * 按钮级权限怎么判。现已去掉「token 再写一份非 HttpOnly cookie」这件事，
 * 这条安全修正只由本文件的断言守着。
 *
 * `@pureadmin/utils` 的 storageLocal 在测试环境里拿不到可写的 localStorage（内部在模块
 * 初始化期就绑定了 storage），所以只替换 storageLocal，其余纯函数（isString /
 * isIncludeAllChildren）仍用真实实现——hasPerms 的语义要测真的那个。
 */

const env = vi.hoisted(() => {
  const jar = new Map<string, string>()
  const store = new Map<string, string>()
  const cookieSets: Array<[string, string, unknown]> = []
  const cookieRemoves: string[] = []
  return { jar, store, cookieSets, cookieRemoves }
})

vi.mock('js-cookie', () => ({
  default: {
    get: (name: string) => env.jar.get(name),
    set: (name: string, value: string, attrs?: unknown) => {
      env.cookieSets.push([name, value, attrs])
      env.jar.set(name, value)
      return `${name}=${value}`
    },
    remove: (name: string) => {
      env.cookieRemoves.push(name)
      env.jar.delete(name)
    },
  },
}))

vi.mock('@pureadmin/utils', async importOriginal => {
  const actual = await importOriginal<typeof import('@pureadmin/utils')>()
  return {
    ...actual,
    storageLocal: () => ({
      getItem: (key: string) => {
        const raw = env.store.get(key)
        return raw === undefined ? undefined : JSON.parse(raw)
      },
      setItem: (key: string, value: unknown) => {
        env.store.set(key, JSON.stringify(value))
      },
      removeItem: (key: string) => {
        env.store.delete(key)
      },
    }),
  }
})

const userStore = vi.hoisted(() => ({
  isRemembered: false,
  loginDay: 7,
  permissions: [] as string[],
  SET_AVATAR: () => {},
  SET_USERNAME: () => {},
  SET_NICKNAME: () => {},
  SET_ROLES: () => {},
  SET_PERMS: () => {},
}))

vi.mock('@/store/modules/user', () => ({
  useUserStoreHook: () => userStore,
}))

const { getToken, setToken, removeToken, hasPerms, formatToken, userKey } =
  await import('./auth')

const ONE_HOUR = 3_600_000

function fullLogin(overrides: Record<string, unknown> = {}) {
  return {
    accessToken: 'access-1',
    refreshToken: 'refresh-1',
    expires: new Date(Date.now() + ONE_HOUR),
    avatar: 'a.png',
    username: 'admin',
    nickname: '管理员',
    roles: ['admin'],
    permissions: ['browser:read'],
    ...overrides,
  }
}

function storedProfile() {
  const raw = env.store.get(userKey)
  return raw === undefined ? undefined : JSON.parse(raw)
}

describe('admin auth', () => {
  beforeEach(() => {
    env.jar.clear()
    env.store.clear()
    env.cookieSets.length = 0
    env.cookieRemoves.length = 0
    userStore.isRemembered = false
    userStore.loginDay = 7
    userStore.permissions = []
  })

  it('keeps session data in localStorage and only a login flag in cookies', () => {
    setToken(fullLogin())

    expect(storedProfile()).toMatchObject({
      accessToken: 'access-1',
      refreshToken: 'refresh-1',
      username: 'admin',
      nickname: '管理员',
      roles: ['admin'],
      permissions: ['browser:read'],
    })
    expect(typeof storedProfile().expires).toBe('number')

    // token 不再写到 cookie，只留登录标记；旧版遗留的 token cookie 顺手清掉
    expect(env.jar.get('multiple-tabs')).toBe('true')
    expect(env.jar.has('authorized-token')).toBe(false)
    expect(env.cookieRemoves).toContain('authorized-token')
    expect(env.cookieSets.map(([name]) => name)).toEqual(['multiple-tabs'])
  })

  it('marks the login cookie strict and non-persistent unless "remember me" is on', () => {
    setToken(fullLogin())

    expect(env.cookieSets[0][2]).toEqual({ sameSite: 'strict', secure: false })
  })

  it('adds the remember-me lifetime in days to the login cookie', () => {
    userStore.isRemembered = true
    userStore.loginDay = 3
    setToken(fullLogin())

    expect(env.cookieSets[0][2]).toEqual({
      sameSite: 'strict',
      secure: false,
      expires: 3,
    })
  })

  it('keeps the stored profile when a token refresh omits profile fields', () => {
    setToken(fullLogin())
    setToken({
      accessToken: 'access-2',
      refreshToken: 'refresh-2',
      expires: new Date(Date.now() + ONE_HOUR),
    })

    expect(storedProfile()).toMatchObject({
      accessToken: 'access-2',
      refreshToken: 'refresh-2',
      username: 'admin',
      nickname: '管理员',
      roles: ['admin'],
      permissions: ['browser:read'],
    })
  })

  it('clears the profile, both cookies and getToken on removeToken', () => {
    setToken(fullLogin())
    removeToken()

    expect(storedProfile()).toBeUndefined()
    expect(getToken()).toBeUndefined()
    expect(env.jar.size).toBe(0)
    expect(env.cookieRemoves).toEqual(
      expect.arrayContaining(['authorized-token', 'multiple-tabs']),
    )
  })

  it('formats bearer tokens', () => {
    expect(formatToken('abc')).toBe('Bearer abc')
  })

  it('treats "*:*:*" as every permission', () => {
    userStore.permissions = ['*:*:*']
    expect(hasPerms('anything')).toBe(true)
    expect(hasPerms(['a', 'b'])).toBe(true)
  })

  it('matches a single code and requires every code for arrays', () => {
    userStore.permissions = ['browser:read', 'browser:write']
    expect(hasPerms('browser:read')).toBe(true)
    expect(hasPerms('browser:delete')).toBe(false)
    expect(hasPerms(['browser:read', 'browser:write'])).toBe(true)
    expect(hasPerms(['browser:read', 'browser:delete'])).toBe(false)
  })

  it('denies empty input and an empty permission list', () => {
    userStore.permissions = ['browser:read']
    expect(hasPerms('')).toBe(false)
    userStore.permissions = []
    expect(hasPerms('browser:read')).toBe(false)
  })
})
