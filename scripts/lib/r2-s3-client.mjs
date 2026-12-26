/**
 * R2（S3 兼容 API）最小客户端，供 scripts/ 下的运维脚本共用（proxy-core-sync-audit、sync-path-audit）。
 * 环境变量只在本机使用、不写入仓库：
 *   R2_ACCOUNT_ID 或 R2_ENDPOINT、R2_ACCESS_KEY_ID、R2_SECRET_ACCESS_KEY、R2_BUCKET（默认 mb-browsers）
 */
import { createRequire } from 'node:module'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

function decodeXml(s) {
  return s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, '\'').replace(/&amp;/g, '&')
}

export function createR2Client() {
  const accessKeyId = process.env.R2_ACCESS_KEY_ID
  const secretAccessKey = process.env.R2_SECRET_ACCESS_KEY
  const endpoint = process.env.R2_ENDPOINT
    ?? (process.env.R2_ACCOUNT_ID ? `https://${process.env.R2_ACCOUNT_ID}.r2.cloudflarestorage.com` : undefined)
  if (!accessKeyId || !secretAccessKey || !endpoint)
    throw new Error('需要 R2_ACCESS_KEY_ID、R2_SECRET_ACCESS_KEY 与 R2_ACCOUNT_ID（或 R2_ENDPOINT）')
  // aws4fetch 只装在 apps/api（pnpm 隔离），从那里解析
  const require = createRequire(join(repoRoot, 'apps', 'api', 'package.json'))
  const { AwsClient } = require('aws4fetch')
  const aws = new AwsClient({ accessKeyId, secretAccessKey, service: 's3', region: 'auto' })
  const bucket = process.env.R2_BUCKET ?? 'mb-browsers'
  const base = `${endpoint.replace(/\/$/, '')}/${bucket}`

  async function call(method, key, init = {}) {
    const url = new URL(key ? `${base}/${key.split('/').map(encodeURIComponent).join('/')}` : base)
    for (const [k, v] of Object.entries(init.query ?? {}))
      url.searchParams.set(k, v)
    const res = await aws.fetch(url.toString(), { method, body: init.body, headers: init.headers })
    if (!res.ok && !(method === 'DELETE' && res.status === 404))
      throw new Error(`${method} ${key ?? '(list)'} → ${res.status} ${await res.text()}`)
    return res
  }

  return {
    /** 供有写操作的脚本在动手前向操作者展示目标。 */
    bucket,
    endpoint: endpoint.replace(/\/$/, ''),
    async list(prefix, delimiter) {
      const keys = []
      const prefixes = []
      let token
      do {
        const query = { 'list-type': '2', prefix }
        if (delimiter)
          query.delimiter = delimiter
        if (token)
          query['continuation-token'] = token
        const xml = await (await call('GET', null, { query })).text()
        for (const m of xml.matchAll(/<Key>([^<]*)<\/Key>/g))
          keys.push(decodeXml(m[1]))
        for (const m of xml.matchAll(/<CommonPrefixes><Prefix>([^<]*)<\/Prefix><\/CommonPrefixes>/g))
          prefixes.push(decodeXml(m[1]))
        token = /<IsTruncated>true<\/IsTruncated>/.test(xml)
          ? decodeXml(xml.match(/<NextContinuationToken>([^<]*)<\/NextContinuationToken>/)?.[1] ?? '')
          : undefined
      } while (token)
      return { keys, prefixes }
    },
    async getJson(key) {
      return (await call('GET', key)).json()
    },
    /** 自定义 metadata（`x-amz-meta-*`，键为小写、不带前缀）与 Last-Modified；改写对象前用它保留原值。 */
    async headMeta(key) {
      const res = await call('HEAD', key)
      const metadata = {}
      for (const [name, value] of res.headers) {
        if (name.toLowerCase().startsWith('x-amz-meta-'))
          metadata[name.toLowerCase().slice('x-amz-meta-'.length)] = value
      }
      return { metadata, lastModified: res.headers.get('last-modified') }
    },
    async putJson(key, value, metadata = {}) {
      const headers = { 'Content-Type': 'application/json' }
      for (const [name, v] of Object.entries(metadata))
        headers[`x-amz-meta-${name}`] = v
      await call('PUT', key, { body: JSON.stringify(value), headers })
    },
    async del(key) {
      await call('DELETE', key)
    },
  }
}
