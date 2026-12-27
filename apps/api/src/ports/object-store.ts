/**
 * ADR-025：对象存储端口。业务代码只经 `env.STORAGE` 使用这个接口，不接触任何具体存储的类型。
 *
 * 内置适配器：
 * - Cloudflare R2 binding → `r2ObjectStore`（apps/api/src/adapters/r2-object-store.ts）
 * - 本地目录 → `createFsObjectStore`（apps/server）
 * 其它存储（S3 兼容、OSS、GCS…）实现本接口并通过契约测试（`object-store.contract.ts`）即可接入。
 *
 * 语义约定（适配器必须满足，契约测试逐条覆盖）：
 * - 写入原子：读者要么看到旧对象，要么看到完整的新对象。
 * - 条件写原子：`onlyIf` 的判定与写入之间不能被同 key 的其它写入插入；条件不满足时返回 null、不写入。
 * - `get` 返回的对象是读取那一刻的快照：之后被覆盖也不影响已取得的正文。
 * - `list` 按 key 字典序；`delimiter` 把下一级「目录」折叠为 `delimitedPrefixes`；
 *   `customMetadata` 只有 `include` 里声明时才返回。
 * - 分片上传在 `complete` 之前对象不可见；除最后一片外各片必须等长。
 */

export interface ObjectHttpMetadata {
  contentType?: string
}

/** 对象元数据（head / put / list 返回）。 */
export interface StoredObject {
  key: string
  size: number
  /** 不带引号的 etag；条件写用它比较。 */
  etag: string
  uploaded: Date
  httpMetadata?: ObjectHttpMetadata
  customMetadata?: Record<string, string>
}

/** 带正文的对象（get 返回）。正文只能消费一次。 */
export interface StoredObjectBody extends StoredObject {
  readonly body: ReadableStream<Uint8Array>
  arrayBuffer: () => Promise<ArrayBuffer>
  text: () => Promise<string>
  json: <T = unknown>() => Promise<T>
}

/** 条件写：仅当对象不存在 / 仅当当前 etag 等于给定值。 */
export type PutCondition = { absent: true } | { etagMatches: string }

export type ObjectValue = ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob | null

export interface ObjectPutOptions {
  httpMetadata?: ObjectHttpMetadata
  customMetadata?: Record<string, string>
  onlyIf?: PutCondition
}

export interface ObjectListOptions {
  prefix?: string
  delimiter?: string
  cursor?: string
  /** 1–1000，默认 1000。 */
  limit?: number
  include?: Array<'customMetadata'>
}

export interface ObjectList {
  objects: StoredObject[]
  delimitedPrefixes: string[]
  truncated: boolean
  /** truncated 为 true 时提供；原样传回下一次 list 继续。 */
  cursor?: string
}

export interface UploadedPart {
  partNumber: number
  etag: string
}

export interface MultipartUpload {
  readonly key: string
  readonly uploadId: string
  uploadPart: (partNumber: number, value: ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob) => Promise<UploadedPart>
  complete: (parts: UploadedPart[]) => Promise<StoredObject>
  abort: () => Promise<void>
}

export interface ObjectStore {
  head: (key: string) => Promise<StoredObject | null>
  get: (key: string) => Promise<StoredObjectBody | null>
  /** onlyIf 不满足时返回 null。 */
  put: (key: string, value: ObjectValue, options?: ObjectPutOptions) => Promise<StoredObject | null>
  /** 不存在的 key 忽略。 */
  delete: (keys: string | string[]) => Promise<void>
  list: (options?: ObjectListOptions) => Promise<ObjectList>
  createMultipartUpload: (key: string, options?: { httpMetadata?: ObjectHttpMetadata, customMetadata?: Record<string, string> }) => Promise<MultipartUpload>
}
