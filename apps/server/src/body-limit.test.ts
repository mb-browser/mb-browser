import { describe, expect, it } from 'vitest'
import { isUploadRoute, limitRequestBody, MAX_REQUEST_BYTES } from './body-limit.js'

function chunked(total: number, chunk = 64 * 1024): ReadableStream<Uint8Array> {
  let sent = 0
  return new ReadableStream({
    pull(controller) {
      if (sent >= total) {
        controller.close()
        return
      }
      const size = Math.min(chunk, total - sent)
      sent += size
      controller.enqueue(new Uint8Array(size))
    },
  })
}

describe('limitRequestBody', () => {
  it('classifies upload routes', () => {
    expect(isUploadRoute('PUT', '/api/browsers/b1/sync/bundle-staging/v1')).toBe(true)
    expect(isUploadRoute('PUT', '/api/browsers/b1/sync/objects/abc')).toBe(true)
    expect(isUploadRoute('PUT', '/api/browsers/b1/extensions/staging/abc')).toBe(true)
    expect(isUploadRoute('POST', '/api/client/logs')).toBe(true)
    expect(isUploadRoute('POST', '/api/auth/login')).toBe(false)
    expect(isUploadRoute('GET', '/api/browsers/b1/sync/objects/abc')).toBe(false)
  })

  it('rejects a declared length over the limit before reading', () => {
    const res = limitRequestBody(new Request('http://mb.test/api/auth/login', {
      method: 'POST',
      headers: { 'content-length': String(MAX_REQUEST_BYTES + 1) },
      body: 'x',
    }), 1024)
    expect(res).toBeInstanceOf(Response)
    expect((res as Response).status).toBe(413)
  })

  it('applies the upload limit to upload routes', () => {
    const req = (size: number) => new Request('http://mb.test/api/browsers/b1/sync/bundle-staging/v1', {
      method: 'PUT',
      headers: { 'content-length': String(size) },
      body: 'x',
    })
    expect(limitRequestBody(req(1000), 1000)).not.toBeInstanceOf(Response)
    expect((limitRequestBody(req(1001), 1000) as Response).status).toBe(413)
  })

  it('stops a chunked body once it passes the limit', async () => {
    const limited = limitRequestBody(new Request('http://mb.test/api/browsers/b1/sync/objects/abc', {
      method: 'PUT',
      body: chunked(10_000, 1000),
      duplex: 'half',
    } as RequestInit), 4000)
    if (limited instanceof Response)
      throw new Error('expected a request')
    await expect(limited.request.arrayBuffer()).rejects.toThrow()
    expect(limited.exceeded()).toBe(true)
  })

  it('passes a chunked body within the limit through unchanged', async () => {
    const limited = limitRequestBody(new Request('http://mb.test/api/browsers/b1/sync/objects/abc', {
      method: 'PUT',
      body: chunked(3000, 1000),
      duplex: 'half',
    } as RequestInit), 4000)
    if (limited instanceof Response)
      throw new Error('expected a request')
    expect((await limited.request.arrayBuffer()).byteLength).toBe(3000)
    expect(limited.exceeded()).toBe(false)
  })
})
