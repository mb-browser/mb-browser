import type {
  MultipartUpload,
  ObjectList,
  ObjectPutOptions,
  ObjectStore,
  PutCondition,
  StoredObject,
  StoredObjectBody,
} from '../ports/object-store.js'

/**
 * ADR-025：Cloudflare R2 binding → ObjectStore。
 * 只做形状翻译：条件写改写为 R2 的 onlyIf；返回值截取端口声明的字段。
 */

/**
 * 「仅当不存在」用 Headers 的 `If-None-Match: *`：R2 文档没有承诺 `R2Conditional.etagDoesNotMatch` 把 `*` 当通配，
 * 而 Headers 形式按 RFC 7232 处理 `*`。
 */
function toR2Condition(cond: PutCondition): R2Conditional | Headers {
  if ('absent' in cond)
    return new Headers({ 'If-None-Match': '*' })
  return { etagMatches: cond.etagMatches }
}

function toStored(obj: R2Object): StoredObject {
  return {
    key: obj.key,
    size: obj.size,
    etag: obj.etag,
    uploaded: obj.uploaded,
    httpMetadata: obj.httpMetadata ? { contentType: obj.httpMetadata.contentType } : undefined,
    customMetadata: obj.customMetadata,
  }
}

function toStoredBody(obj: R2ObjectBody): StoredObjectBody {
  return {
    ...toStored(obj),
    get body() {
      return obj.body as ReadableStream<Uint8Array>
    },
    arrayBuffer: () => obj.arrayBuffer(),
    text: () => obj.text(),
    json: <T>() => obj.json<T>(),
  }
}

export function r2ObjectStore(bucket: R2Bucket): ObjectStore {
  return {
    async head(key) {
      const obj = await bucket.head(key)
      return obj ? toStored(obj) : null
    },
    async get(key) {
      const obj = await bucket.get(key)
      return obj ? toStoredBody(obj) : null
    },
    async put(key, value, options?: ObjectPutOptions) {
      const obj = await bucket.put(key, value, {
        httpMetadata: options?.httpMetadata,
        customMetadata: options?.customMetadata,
        ...(options?.onlyIf ? { onlyIf: toR2Condition(options.onlyIf) } : {}),
      })
      return obj ? toStored(obj) : null
    },
    async delete(keys) {
      await bucket.delete(keys)
    },
    async list(options): Promise<ObjectList> {
      const res = await bucket.list({
        prefix: options?.prefix,
        delimiter: options?.delimiter,
        cursor: options?.cursor,
        limit: options?.limit,
        include: options?.include,
      })
      return {
        objects: res.objects.map(toStored),
        delimitedPrefixes: res.delimitedPrefixes,
        truncated: res.truncated,
        ...(res.truncated ? { cursor: res.cursor } : {}),
      }
    },
    async createMultipartUpload(key, options): Promise<MultipartUpload> {
      const upload = await bucket.createMultipartUpload(key, options)
      return {
        key: upload.key,
        uploadId: upload.uploadId,
        uploadPart: (partNumber, value) => upload.uploadPart(partNumber, value),
        complete: async parts => toStored(await upload.complete(parts)),
        abort: () => upload.abort(),
      }
    },
  }
}
