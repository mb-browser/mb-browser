import { vi } from 'vitest'
import type { ApiClient } from '../api/client.js'
import { ApiHttpError, createApiClient } from '../api/client.js'
import { InMemorySyncStore } from './in-memory-sync-store.js'

export function createMockSyncApiClient(store: InMemorySyncStore): ApiClient {
  const api = createApiClient({ baseUrl: 'http://in-memory.test', token: 'test-token' })

  // ADR-020：控制器启动会物化扩展；mock 场景无登记项，直接空列表短路
  vi.spyOn(api, 'listBrowserExtensions').mockImplementation(async () => [])
  // ADR-021：启动链会读取绑定代理档案；mock 场景视为未绑定
  vi.spyOn(api, 'getBrowserProxyProfile').mockImplementation(async () => null)

  vi.spyOn(api, 'acquireLock').mockImplementation(async (input) => {
    await store.intercept('acquireLock', input.browserId)
    return {
      ok: true,
      lock: store.acquireLock(input.browserId, input.instanceId, input.ttlSeconds ?? 600),
    }
  })

  vi.spyOn(api, 'releaseLock').mockImplementation(async (input) => {
    await store.intercept('releaseLock', input.browserId)
    return {
      ok: true,
      released: store.releaseLock(input.browserId, input.instanceId),
    }
  })

  vi.spyOn(api, 'renewLock').mockImplementation(async (browserId, instanceId, ttlSeconds) => {
    await store.intercept('renewLock', browserId)
    const lock = store.renewLock(browserId, instanceId, ttlSeconds ?? 600)
    if (!lock)
      throw new ApiHttpError(409, 'Lock not held by this instance', 'lock_lost')
    return { ok: true, lock }
  })

  vi.spyOn(api, 'heartbeat').mockImplementation(async (input) => {
    const now = new Date().toISOString()
    return {
      id: input.instanceId,
      browserId: input.browserId,
      machineId: input.machineId,
      platform: input.platform,
      status: input.status,
      pid: input.pid ?? null,
      lastHeartbeatAt: now,
      createdAt: now,
      updatedAt: now,
    }
  })

  vi.spyOn(api, 'getBrowser').mockImplementation(async id => ({
    id,
    name: 'E2E Browser',
    r2Prefix: `browsers/${id}`,
    notes: null,
    groupId: null,
    groupName: null,
    tags: [],
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    userAgent: null,
    fingerprintSeed: null,
    // ADR-018 归属/能力视图
    ownerUserId: null,
    ownerUsername: null,
    isPool: true,
    accessRole: 'pool' as const,
    capabilities: { use: true, manage: true, share: true, delete: true, clone: true },
  }))

  vi.spyOn(api, 'getBrowserConfig').mockImplementation(async (browserId) => ({
    browserId,
    userAgent: null,
    fingerprintSeed: null,
    proxy: { server: null, username: null, bypass: null, hasPassword: false },
    proxyProfile: null,
    geoMode: 'manual',
    timezone: null,
    locale: null,
    geoLookupTemplateId: null,
    geoResolvedAt: null,
    geoResolvedIp: null,
    humanize: false,
    viewport: null,
    configVersion: 1,
    updatedAt: new Date().toISOString(),
  }))

  vi.spyOn(api, 'getBrowserLaunchSecrets').mockImplementation(async (browserId) => ({
    browserId,
    proxyPassword: null,
  }))

  vi.spyOn(api, 'getDefaultGeoLookupTemplate').mockResolvedValue({
    id: 'tpl-test',
    name: 'test',
    isDefault: true,
    url: 'https://ipinfo.io/json',
    method: 'GET',
    headers: {},
    fieldMap: { ip: 'ip', timezone: 'timezone', countryCode: 'country' },
    localeMap: { US: 'en-US' },
  })

  vi.spyOn(api, 'getGeoLookupTemplate').mockImplementation(async id => ({
    id,
    name: 'test',
    isDefault: id === 'tpl-test',
    url: 'https://ipinfo.io/json',
    method: 'GET',
    headers: {},
    fieldMap: { ip: 'ip', timezone: 'timezone', countryCode: 'country' },
    localeMap: { US: 'en-US' },
  }))

  vi.spyOn(api, 'requestUploadCredentials').mockResolvedValue({
    mode: 'worker_proxy',
    accountId: 'local',
    bucket: 'mb-browsers',
    r2Prefix: 'browsers/',
    objects: {},
  })

  vi.spyOn(api, 'requestDownloadCredentials').mockResolvedValue({
    mode: 'worker_proxy',
    accountId: 'local',
    bucket: 'mb-browsers',
    r2Prefix: 'browsers/',
    objects: {},
  })

  vi.spyOn(api, 'uploadBundle').mockImplementation(async (browserId, data, instanceId) => {
    const bytes = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data instanceof Uint8Array ? data : new Uint8Array(data)
    await store.intercept('uploadBundle', browserId)
    const manifest = store.putBundleAs(instanceId, browserId, bytes)
    return { ok: true, manifest }
  })

  vi.spyOn(api, 'uploadBundleStaging').mockImplementation(async (browserId, versionId, data, instanceId) => {
    const bytes = data instanceof Blob ? new Uint8Array(await data.arrayBuffer()) : data instanceof Uint8Array ? data : new Uint8Array(data)
    await store.intercept('uploadStaging', browserId)
    store.putStagingBundleAs(instanceId, browserId, versionId, bytes)
    return { ok: true, size: bytes.byteLength }
  })

  vi.spyOn(api, 'downloadBundle').mockImplementation(async (browserId) => {
    await store.intercept('downloadBundle', browserId)
    const bundle = store.getBundle(browserId)
    if (!bundle)
      return null
    // 拷贝成独立 ArrayBuffer，避免 SharedArrayBuffer 类型与底层池串扰
    return new Uint8Array(bundle).buffer
  })

  vi.spyOn(api, 'uploadStorageStateStaging').mockImplementation(async (browserId, versionId, data, instanceId) => {
    store.putStagingStorageStateAs(instanceId, browserId, versionId, data)
    return { ok: true }
  })

  vi.spyOn(api, 'uploadStorageState').mockImplementation(async (browserId, data) => {
    store.putStorageState(browserId, data)
    return { ok: true }
  })

  vi.spyOn(api, 'downloadStorageState').mockImplementation(async (browserId) => {
    return store.getStorageState(browserId)
  })

  vi.spyOn(api, 'getSyncHead').mockImplementation(async (browserId) => {
    await store.intercept('getHead', browserId)
    return store.getHead(browserId)
  })

  vi.spyOn(api, 'getSyncVersion').mockImplementation(async (browserId, versionId) => {
    await store.intercept('getVersion', browserId)
    const version = store.getVersion(browserId, versionId)
    if (!version)
      throw new ApiHttpError(404, 'Version not found')
    return version
  })

  vi.spyOn(api, 'pushSyncVersion').mockImplementation(async (browserId, version, instanceId, options) => {
    await store.intercept('push', browserId)
    const { expectedHead } = store.preparePush(instanceId, version, options)
    // 校验与写 head 之间留一个可注入的间隙，用于构造并发推进（CAS）
    await store.intercept('pushCommit', browserId)
    const head = store.commitPush(version, expectedHead)
    return { ok: true, head }
  })

  vi.spyOn(api, 'uploadSyncObject').mockImplementation(async (browserId, hash, data, instanceId) => {
    const bytes = data instanceof Uint8Array ? data : new Uint8Array(data)
    await store.intercept('uploadObject', browserId)
    store.putObjectAs(instanceId, browserId, hash, bytes)
    return { ok: true, hash }
  })

  vi.spyOn(api, 'downloadSyncObject').mockImplementation(async (browserId, hash) => {
    await store.intercept('downloadObject', browserId)
    const obj = store.getObject(browserId, hash)
    if (!obj)
      return null
    return new Uint8Array(obj).buffer
  })

  vi.spyOn(api, 'getSyncStatus').mockImplementation(async (browserId) => {
    return store.getSyncStatus(browserId)
  })

  // 接管链路：测试默认无请求，避免真实 fetch
  vi.spyOn(api, 'getPendingTakeoverForHolder').mockResolvedValue({ request: null })
  vi.spyOn(api, 'getLatestTakeoverForRequester').mockResolvedValue({ request: null, holderStale: true })

  // clone：返回派生 Browser；本地目录与 seed 轮换由 controller/服务端各自负责
  let cloneSeq = 0
  vi.spyOn(api, 'cloneUserBrowser').mockImplementation(async (sourceBrowserId, input = {}) => {
    const source = await api.getBrowser(sourceBrowserId)
    const id = `clone-${++cloneSeq}`
    store.cloneBrowser(sourceBrowserId, id)
    return {
      ...source,
      id,
      name: input.name ?? `${source.name} (clone)`,
    }
  })

  return api
}
