import { bundleStagingObjectName, storageStateStagingObjectName } from '@mb-browser/shared'
import type { BrowserDataObjectName } from '@mb-browser/shared'
import { ApiHttpError, type ApiClient } from '../api/client.js'
import { openFileBlob } from './file-blob.js'
import { downloadFromPresignedUrl, R2ObjectNotFoundError, uploadToPresignedUrl } from './r2-uploader.js'

export interface SyncClientOptions {
  api: ApiClient
  instanceId?: string
}

export class SyncClient {
  private api: ApiClient
  private instanceId?: string

  constructor(options: SyncClientOptions) {
    this.api = options.api
    this.instanceId = options.instanceId
  }

  setInstanceId(instanceId: string | undefined): void {
    this.instanceId = instanceId
  }

  async uploadStorageState(browserId: string, data: unknown): Promise<void> {
    const objectName: BrowserDataObjectName = 'storage-state.json'
    const creds = await this.api.requestUploadCredentials(browserId, [objectName], this.instanceId)
    const json = JSON.stringify(data)

    if (creds.mode === 'worker_proxy') {
      await this.api.uploadStorageState(browserId, data, this.instanceId)
      return
    }

    const presigned = creds.objects[objectName]
    if (!presigned)
      throw new Error(`Missing presigned URL for ${objectName}`)

    await uploadToPresignedUrl(presigned.url, json, presigned.contentType ?? 'application/json')
    await this.api.syncComplete(browserId, {
      uploaded: [objectName],
      sizes: { [objectName]: new TextEncoder().encode(json).byteLength },
    }, this.instanceId)
  }

  /**
   * Stop 时的 storage-state 不直接覆盖正式对象，而是以将要 push 的版本号暂存；
   * push（head CAS）成功后服务端才提升。push 被拒时云端的 profile 与 storage-state 仍属于同一个会话。
   */
  async uploadStorageStateStaging(browserId: string, versionId: string, data: unknown, options?: { signal?: AbortSignal }): Promise<void> {
    const objectName = storageStateStagingObjectName(versionId)
    const signal = options?.signal
    const creds = await this.api.requestUploadCredentials(browserId, [objectName], this.instanceId, { signal })
    if (creds.mode === 'worker_proxy') {
      await this.api.uploadStorageStateStaging(browserId, versionId, data, this.instanceId, { signal })
      return
    }
    const presigned = creds.objects[objectName]
    if (!presigned)
      throw new Error(`Missing presigned URL for ${objectName}`)
    await uploadToPresignedUrl(presigned.url, JSON.stringify(data), presigned.contentType ?? 'application/json', { signal })
  }

  /**
   * 三态——有则返回内容；云端明确没有（404）返回 null；
   * 其余（网络、5xx、凭证缺失、内容不可解析）一律抛出。
   * storage-state 是跨 OS 登录的唯一来源，把失败当作「没有」会以登出态启动并把登出态写回云端。
   */
  async downloadStorageState(browserId: string): Promise<unknown | null> {
    const objectName: BrowserDataObjectName = 'storage-state.json'
    const creds = await this.api.requestDownloadCredentials(browserId, [objectName], this.instanceId)

    if (creds.mode === 'worker_proxy')
      return this.api.downloadStorageState(browserId, this.instanceId)

    const presigned = creds.objects[objectName]
    if (!presigned)
      throw new Error(`Missing presigned URL for ${objectName}`)

    let buffer: ArrayBuffer
    try {
      buffer = await downloadFromPresignedUrl(presigned.url)
    }
    catch (err) {
      if (err instanceof R2ObjectNotFoundError)
        return null
      throw err
    }
    return JSON.parse(new TextDecoder().decode(buffer))
  }

  async uploadBundle(browserId: string, tarPath: string): Promise<void> {
    const objectName: BrowserDataObjectName = 'bundle.tar.gz'
    // 文件后端 Blob 流式上传，不整体读入内存
    const blob = await openFileBlob(tarPath, 'application/gzip')
    const creds = await this.api.requestUploadCredentials(browserId, [objectName], this.instanceId)

    if (creds.mode === 'worker_proxy') {
      await this.api.uploadBundle(browserId, blob, this.instanceId)
      return
    }

    const presigned = creds.objects[objectName]
    if (!presigned)
      throw new Error(`Missing presigned URL for ${objectName}`)

    await uploadToPresignedUrl(presigned.url, blob, presigned.contentType ?? 'application/gzip')
    await this.api.syncComplete(browserId, {
      uploaded: [objectName],
      sizes: { [objectName]: blob.size },
    }, this.instanceId)
  }

  /**
   * 全量上传第一阶段，把 bundle 传到 `bundle-staging/<versionId>.tar.gz`；
   * push（head CAS）成功后由服务端提升为正式 bundle，失败则服务端删除暂存。
   * 返回 'legacy' 表示服务端尚未升级（不认识暂存路由 / 对象名），已回退为旧的直接覆盖 bundle。
   */
  async uploadBundleStaging(browserId: string, versionId: string, tarPath: string, options?: { signal?: AbortSignal }): Promise<'staged' | 'legacy'> {
    const objectName = bundleStagingObjectName(versionId)
    const signal = options?.signal
    const blob = await openFileBlob(tarPath, 'application/gzip')
    let creds
    try {
      creds = await this.api.requestUploadCredentials(browserId, [objectName], this.instanceId, { signal })
    }
    catch (err) {
      // 旧服务端的对象名白名单不含 staging：400 invalid_body
      if (err instanceof ApiHttpError && err.status === 400 && err.code === 'invalid_body') {
        await this.uploadBundle(browserId, tarPath)
        return 'legacy'
      }
      throw err
    }

    if (creds.mode === 'worker_proxy') {
      try {
        await this.api.uploadBundleStaging(browserId, versionId, blob, this.instanceId, { signal })
      }
      catch (err) {
        // 旧服务端没有暂存路由：404 且不是业务错误码
        if (err instanceof ApiHttpError && err.status === 404 && !err.code) {
          await this.uploadBundle(browserId, tarPath)
          return 'legacy'
        }
        throw err
      }
      return 'staged'
    }

    const presigned = creds.objects[objectName]
    if (!presigned)
      throw new Error(`Missing presigned URL for ${objectName}`)
    await uploadToPresignedUrl(presigned.url, blob, presigned.contentType ?? 'application/gzip', { signal })
    return 'staged'
  }

  /**
   * 三态——写入成功返回 true；云端明确没有 bundle（404）返回 false；
   * 其余（网络、5xx、凭证缺失）一律抛出，调用方不得把失败当作「云端为空」。
   */
  async downloadBundle(browserId: string, destPath: string): Promise<boolean> {
    const objectName: BrowserDataObjectName = 'bundle.tar.gz'
    const creds = await this.api.requestDownloadCredentials(browserId, [objectName], this.instanceId)

    let data: ArrayBuffer | null = null
    if (creds.mode === 'worker_proxy') {
      data = await this.api.downloadBundle(browserId, this.instanceId)
    }
    else {
      const presigned = creds.objects[objectName]
      if (!presigned)
        throw new Error(`Missing presigned URL for ${objectName}`)
      try {
        data = await downloadFromPresignedUrl(presigned.url)
      }
      catch (err) {
        if (err instanceof R2ObjectNotFoundError)
          return false
        throw err
      }
    }

    if (!data)
      return false

    const { writeFile } = await import('node:fs/promises')
    await writeFile(destPath, Buffer.from(data))
    return true
  }
}

export function createSyncClient(options: SyncClientOptions): SyncClient {
  return new SyncClient(options)
}
