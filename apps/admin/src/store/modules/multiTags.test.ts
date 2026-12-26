// @vitest-environment happy-dom
import { setActivePinia } from 'pinia'
import { beforeEach, describe, expect, it, vi } from 'vitest'

/**
 * multiTags 是 admin 的标签页状态机：哪些路由能进标签、重复怎么判、动态路由
 * 上限怎么替换、缓存开关怎么写盘。它不渲染任何东西，纯规则，最适合单测。
 */

const env = vi.hoisted(() => {
  const store = new Map<string, string>()
  return { store }
})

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

vi.mock('@/router', () => ({
  router: { push: vi.fn(), currentRoute: { value: {} }, options: { routes: [] } },
  resetRouter: vi.fn(),
  constantMenus: [],
}))

const configState = vi.hoisted(() => ({ MaxTagsLevel: 0 }))

vi.mock('@/config', () => ({
  getConfig: () => configState,
  responsiveStorageNameSpace: () => 'mb-admin-',
}))

vi.mock('@/layout/types', () => ({
  routerArrays: [{ path: '/welcome', name: 'Welcome', meta: { title: '首页' } }],
}))

const { useMultiTagsStore } = await import('./multiTags')
const { store: pinia } = await import('@/store')

function tag(path: string, name = path, meta: Record<string, unknown> = {}) {
  return { path, name, meta: { title: name, ...meta } }
}

function tags() {
  return useMultiTagsStore(pinia).multiTags
}

describe('multiTags store', () => {
  beforeEach(() => {
    env.store.clear()
    configState.MaxTagsLevel = 0
    setActivePinia(pinia)
    useMultiTagsStore(pinia).$reset()
    useMultiTagsStore(pinia).handleTags('equal', [tag('/welcome', 'Welcome')])
  })

  it('starts from the fixed tags and replaces them on "equal"', () => {
    expect(tags()).toHaveLength(1)
    useMultiTagsStore(pinia).handleTags('equal', [tag('/a')])
    expect(tags().map(t => t.path)).toEqual(['/a'])
  })

  it('appends a new tag and ignores a duplicate path', () => {
    useMultiTagsStore(pinia).handleTags('push', tag('/a'))
    useMultiTagsStore(pinia).handleTags('push', tag('/a', 'A2'))
    expect(tags().map(t => t.path)).toEqual(['/welcome', '/a'])
  })

  it('treats the same path with different query as a different tag', () => {
    useMultiTagsStore(pinia).handleTags('push', { ...tag('/a'), query: { id: '1' } })
    useMultiTagsStore(pinia).handleTags('push', { ...tag('/a'), query: { id: '2' } })
    useMultiTagsStore(pinia).handleTags('push', { ...tag('/a'), query: { id: '1' } })
    expect(tags()).toHaveLength(3)
  })

  it('skips tags marked hidden, without title, or hidden from the sidebar', () => {
    const store = useMultiTagsStore(pinia)
    store.handleTags('push', tag('/hidden', 'Hidden', { hiddenTag: true }))
    store.handleTags('push', tag('/empty', '', {}))
    store.handleTags('push', tag('/nolink', 'NoLink', { showLink: false }))
    store.handleTags('push', { path: '/external', name: 'https://example.com', meta: { title: 'e' } })

    expect(tags().map(t => t.path)).toEqual(['/welcome'])
  })

  it('replaces the oldest tag of the same dynamic path once dynamicLevel is reached', () => {
    const store = useMultiTagsStore(pinia)
    // dynamicLevel 按「同一 path 已开几个」计数，所以动态路由要靠 query 区分
    store.handleTags('push', { ...tag('/b/detail', 'B1'), query: { id: '1' } })
    store.handleTags('push', { ...tag('/b/detail', 'B2', { dynamicLevel: 2 }), query: { id: '2' } })
    store.handleTags('push', { ...tag('/b/detail', 'B3', { dynamicLevel: 2 }), query: { id: '3' } })

    const kept = tags().filter(t => t.path === '/b/detail')
    expect(kept.map(t => t.query)).toEqual([{ id: '2' }, { id: '3' }])
  })

  it('drops the second tag when MaxTagsLevel is exceeded', () => {
    configState.MaxTagsLevel = 3
    const store = useMultiTagsStore(pinia)
    store.handleTags('push', tag('/a'))
    store.handleTags('push', tag('/b'))
    store.handleTags('push', tag('/c'))

    expect(tags().map(t => t.path)).toEqual(['/welcome', '/b', '/c'])
  })

  it('splices by path and by position, and returns the last tag on "slice"', () => {
    const store = useMultiTagsStore(pinia)
    store.handleTags('push', tag('/a'))
    store.handleTags('push', tag('/b'))

    store.handleTags('splice', '/a')
    expect(tags().map(t => t.path)).toEqual(['/welcome', '/b'])

    store.handleTags('splice', undefined, { startIndex: 0, length: 1 })
    expect(tags().map(t => t.path)).toEqual(['/b'])

    expect(store.handleTags('slice')).toEqual([tag('/b')])
  })

  it('persists tags only while the cache switch is on', () => {
    const store = useMultiTagsStore(pinia)
    store.handleTags('push', tag('/a'))
    expect(env.store.has('mb-admin-tags')).toBe(false)

    store.multiTagsCacheChange(true)
    expect(JSON.parse(env.store.get('mb-admin-tags') as string).map((t: { path: string }) => t.path)).toEqual([
      '/welcome',
      '/a',
    ])

    store.multiTagsCacheChange(false)
    expect(env.store.has('mb-admin-tags')).toBe(false)
  })
})
