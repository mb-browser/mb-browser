import { describe, expect, it, vi } from 'vitest'
import {
  createLogger,
  formatLogLine,
  LOG_MSG_MAX_CHARS,
  parseLogLevel,
  parseLogLevels,
  redactLogText,
  serializeError,
  shouldPersistLevel,
  tryParseLogRecord,
  type LogRecord,
} from './logger.js'

describe('createLogger', () => {
  it('does not emit debug when minLevel is info', () => {
    const lines: LogRecord[] = []
    const log = createLogger({ name: 't', minLevel: 'info', sink: r => lines.push(r) })
    log.debug('test.debug', 'nope')
    log.info('test.info', 'yes', { browserId: 'b1' })
    expect(lines).toHaveLength(1)
    expect(lines[0].event).toBe('test.info')
    expect(lines[0].msg).toBe('yes')
    expect(lines[0].ctx.browserId).toBe('b1')
  })

  it('child merges context', () => {
    const lines: LogRecord[] = []
    const log = createLogger({ name: 't', minLevel: 'debug', sink: r => lines.push(r) })
      .child({ phase: 'start' })
    log.warn('test.warn', 'x', { browserId: 'b' })
    expect(lines[0].ctx).toMatchObject({ phase: 'start', browserId: 'b' })
  })

  it('default sink uses console.warn/error by level', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    const log = vi.spyOn(console, 'log').mockImplementation(() => {})
    try {
      const logger = createLogger({ name: 't', minLevel: 'debug' })
      logger.info('test.info', 'i')
      logger.warn('test.warn', 'w')
      logger.error('test.error', 'e')
      expect(JSON.parse(String(log.mock.calls[0][0])).msg).toBe('i')
      expect(JSON.parse(String(warn.mock.calls[0][0])).msg).toBe('w')
      expect(JSON.parse(String(error.mock.calls[0][0])).msg).toBe('e')
    }
    finally {
      warn.mockRestore()
      error.mockRestore()
      log.mockRestore()
    }
  })

  it('invokes all sinks', () => {
    const a: LogRecord[] = []
    const b: LogRecord[] = []
    const log = createLogger({
      name: 't',
      minLevel: 'debug',
      sinks: [r => a.push(r), r => b.push(r)],
    })
    log.warn('test.warn', 'x')
    expect(a).toHaveLength(1)
    expect(b).toHaveLength(1)
  })

  it('isolates a failing sink from other sinks', () => {
    const lines: LogRecord[] = []
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const log = createLogger({
      name: 't',
      minLevel: 'debug',
      sinks: [
        () => {
          throw new Error('sink down')
        },
        r => lines.push(r),
      ],
    })
    expect(() => log.info('test.info', 'still works')).not.toThrow()
    expect(lines).toHaveLength(1)
  })

  it('extracts traceId/durationMs/err from context', () => {
    const lines: LogRecord[] = []
    const log = createLogger({ name: 't', minLevel: 'debug', sink: r => lines.push(r) })
    const err = new Error('boom')
    log.error('test.error', 'failed', {
      traceId: 'trace-1',
      durationMs: 12,
      browserId: 'b1',
      err,
    })
    const record = lines[0]
    expect(record.traceId).toBe('trace-1')
    expect(record.durationMs).toBe(12)
    expect(record.ctx.traceId).toBeUndefined()
    expect(record.ctx.durationMs).toBeUndefined()
    expect(record.ctx.err).toBeUndefined()
    expect(record.err).toMatchObject({ name: 'Error', message: 'boom' })
    expect(record.err?.stack).toContain('boom')
  })

  it('redacts credentials and configured paths', () => {
    const lines: LogRecord[] = []
    const log = createLogger({
      name: 't',
      minLevel: 'debug',
      sink: r => lines.push(r),
      redactPaths: ['C:\\Users\\alice'],
    })
    log.error('test.error', 'failed at C:\\Users\\alice\\app with Bearer abc.def and token=xyz', {
      authorization: 'Bearer abc.def',
      password: 'p@ss',
      nested: { refreshToken: 'r1', cookie: 'c1' },
      path: 'C:\\Users\\alice\\app',
      err: new Error('at C:\\Users\\alice\\app Bearer abc.def token=xyz'),
    })
    const record = lines[0]
    expect(record.msg).not.toContain('abc.def')
    expect(record.msg).not.toContain('token=xyz')
    expect(record.msg).not.toContain('C:\\Users\\alice')
    expect(record.ctx.authorization).toBe('[redacted]')
    expect(record.ctx.password).toBe('[redacted]')
    expect(record.ctx.nested).toMatchObject({ refreshToken: '[redacted]', cookie: '[redacted]' })
    expect(record.ctx.path).toBe('~\\app')
    expect(record.err?.message).toBe('at ~\\app Bearer [redacted] token=[redacted]')
  })

  it('redacts URL userinfo and sensitive key names', () => {
    const lines: LogRecord[] = []
    const log = createLogger({ name: 't', minLevel: 'debug', sink: r => lines.push(r) })
    log.warn('test.warn', 'proxy http://alice:s3cret@proxy.example:8080 and vless://1b2c-uuid@node.example:443?x=1 failed', {
      proxy: 'socks5://bob:hunter2@10.0.0.1:1080',
      uuid: '11111111-2222-3333-4444-555555555555',
      link: 'vless://abc@h:443',
      proxyConfig: { server: 'x' },
      privateKey: 'pk',
      licenseKey: 'mbl_x',
      dek: 'AAAA',
      nested: { uuid: 'u', plain: 'http://example.com/path' },
    })
    const record = lines[0]
    expect(record.msg).not.toContain('s3cret')
    expect(record.msg).not.toContain('alice')
    expect(record.msg).not.toContain('1b2c-uuid')
    expect(record.msg).toContain('http://[redacted]@proxy.example:8080')
    expect(record.ctx.proxy).toBe('socks5://[redacted]@10.0.0.1:1080')
    for (const key of ['uuid', 'link', 'proxyConfig', 'privateKey', 'licenseKey', 'dek'])
      expect(record.ctx[key], key).toBe('[redacted]')
    expect(record.ctx.nested).toEqual({ uuid: '[redacted]', plain: 'http://example.com/path' })
  })

  it('does not over-redact ordinary keys that merely contain the words', () => {
    const lines: LogRecord[] = []
    const log = createLogger({ name: 't', minLevel: 'debug', sink: r => lines.push(r) })
    log.info('test.info', 'ok', { linked: true, browserId: 'b1', deku: 1 })
    expect(lines[0].ctx).toMatchObject({ linked: true, browserId: 'b1', deku: 1 })
  })

  it('userinfo with "@", "/", "?" or "#" inside the password is fully redacted', () => {
    for (const [input, secret] of [
      ['proxy http://alice:p@ss@proxy.example:8080 failed', 'ss@'],
      ['proxy http://alice:pa/ss@proxy.example:8080 failed', 'ss'],
      ['proxy socks5://alice:pa?ss@10.0.0.1:1080 failed', 'ss'],
      ['proxy http://alice:pa#ss@proxy.example:8080 failed', 'ss'],
    ] as const) {
      const out = redactLogText(input)
      expect(out, input).not.toContain('alice')
      expect(out, input).not.toContain(secret)
      expect(out, input).toContain('[redacted]@')
      expect(out, input).toContain(' failed')
    }
    expect(redactLogText('http://alice:p@ss@proxy.example:8080')).toBe('http://[redacted]@proxy.example:8080')
  })

  it('URLs without credentials are left alone, including "@" in the path or query', () => {
    for (const input of [
      'GET https://example.com/users/@alice ok',
      'GET https://example.com:8443/a?email=a@b.com ok',
      'GET http://[::1]:8080/x@y ok',
      'GET http://[2001:db8::1]/x@y ok',
      'see https://example.com',
      'a://b c://d',
      'ratio 1://2',
    ])
      expect(redactLogText(input), input).toBe(input)
  })

  it('every credentialed URL in one string is redacted, also when nested in a query', () => {
    const out = redactLogText('a http://u1:p1@h1 b https://h2/r?next=http://u2:p2@h3/x c')
    expect(out).toBe('a http://[redacted]@h1 b https://h2/r?next=http://[redacted]@h3/x c')
  })

  it('redaction is linear — 200KB of "a." finishes quickly', () => {
    const input = 'a.'.repeat(100_000)
    const start = performance.now()
    expect(redactLogText(input)).toBe(input)
    // 修复前 80KB 约 2.3s；阈值留足 CI 抖动余量
    expect(performance.now() - start).toBeLessThan(200)

    for (const hostile of ['a://'.repeat(50_000), 'x://a:b/'.repeat(25_000), 'Bearer '.repeat(30_000), 'token='.repeat(30_000), `http://${'u:p/'.repeat(50_000)}`]) {
      const t0 = performance.now()
      redactLogText(hostile)
      expect(performance.now() - t0, hostile.slice(0, 16)).toBeLessThan(200)
    }
  })

  it('the logger truncates before redacting, and a credential cut by the truncation does not leak', () => {
    const lines: LogRecord[] = []
    const log = createLogger({ name: 't', minLevel: 'debug', sink: r => lines.push(r) })
    const start = performance.now()
    log.warn('test.warn', 'a.'.repeat(100_000), { big: 'a.'.repeat(100_000), err: new Error('a.'.repeat(100_000)) })
    expect(performance.now() - start).toBeLessThan(200)
    expect(lines[0].msg.length).toBeLessThanOrEqual(LOG_MSG_MAX_CHARS + 1)

    // userinfo 很长，"@" 落在预截断窗口之外：不能因为看不到 "@" 就把前半段口令原样写出
    const longSecret = `hunter2${'x'.repeat(20_000)}`
    log.warn('test.warn', `${'pad '.repeat(450)}http://bob:${longSecret}@proxy.example:8080 tail`)
    expect(lines[1].msg).not.toContain('hunter2')
    expect(lines[1].msg).not.toContain('bob')
    expect(lines[1].msg.length).toBeLessThanOrEqual(LOG_MSG_MAX_CHARS + 1)

    // 截断点之后的内容不参与输出，截断点之前的凭据照常脱敏
    log.warn('test.warn', `http://bob:hunter2@proxy.example:8080 ${'y'.repeat(50_000)}`)
    expect(lines[2].msg.startsWith('http://[redacted]@proxy.example:8080 ')).toBe(true)
  })

  it('truncates long messages and stacks', () => {
    const lines: LogRecord[] = []
    const log = createLogger({ name: 't', minLevel: 'debug', sink: r => lines.push(r) })
    const err = new Error('x'.repeat(10_000))
    log.error('test.error', 'y'.repeat(10_000), { err })
    expect(lines[0].msg.length).toBeLessThanOrEqual(2_001)
    expect(lines[0].err?.message.length).toBeLessThanOrEqual(2_001)
    expect(lines[0].err?.stack?.length ?? 0).toBeLessThanOrEqual(8_001)
  })

  it('shouldPersistLevel defaults to warn/error', () => {
    expect(shouldPersistLevel('info')).toBe(false)
    expect(shouldPersistLevel('warn')).toBe(true)
    expect(shouldPersistLevel('error')).toBe(true)
  })

  it('never persists debug and always persists error', () => {
    expect(shouldPersistLevel('debug', ['debug'])).toBe(false)
    expect(shouldPersistLevel('error', [])).toBe(true)
    expect(shouldPersistLevel('info', ['info'])).toBe(true)
  })
})

describe('parseLogLevel', () => {
  it('parses known levels and falls back otherwise', () => {
    expect(parseLogLevel('warn')).toBe('warn')
    expect(parseLogLevel('DEBUG')).toBe('debug')
    expect(parseLogLevel('nope', 'error')).toBe('error')
    expect(parseLogLevel(undefined)).toBe('info')
  })

  it('parses persist level lists', () => {
    expect(parseLogLevels('info, WARN ,error')).toEqual(['info', 'warn', 'error'])
    expect(parseLogLevels('warn,warn')).toEqual(['warn'])
    expect(parseLogLevels('nope')).toEqual(['warn', 'error'])
    expect(parseLogLevels(undefined)).toEqual(['warn', 'error'])
    expect(parseLogLevels('', ['debug'])).toEqual(['debug'])
  })
})

describe('serializeError', () => {
  it('keeps code/status and cause chain', () => {
    const cause = new Error('root')
    const err = Object.assign(new Error('outer'), { code: 'E_TEST', status: 409, cause })
    const serialized = serializeError(err)
    expect(serialized).toMatchObject({ name: 'Error', message: 'outer', code: 'E_TEST', status: 409 })
    expect(serialized?.cause?.message).toBe('root')
  })

  it('survives circular cause chains', () => {
    const err = new Error('loop') as Error & { cause?: unknown }
    err.cause = err
    expect(serializeError(err)?.message).toBe('loop')
  })
})

describe('log formatting/parsing', () => {
  it('formats event/trace and keeps one line per record', () => {
    const line = formatLogLine({
      v: 2,
      ts: '2026-11-21T00:00:00.000Z',
      level: 'error',
      name: 'api',
      event: 'api.request.fail',
      msg: 'line1\nline2',
      traceId: 'trace-1',
      ctx: { browserId: 'b1' },
      err: { name: 'Error', message: 'boom' },
    })
    expect(line).toContain('[ERROR] api event=api.request.fail trace=trace-1')
    expect(line).toContain('line1\\nline2')
    expect(line).not.toContain('\n')
  })

  it('parses v2 records and v1 records without new fields', () => {
    const v2 = tryParseLogRecord(JSON.stringify({
      v: 2,
      ts: '2026-11-21T00:00:00.000Z',
      level: 'warn',
      name: 'api',
      event: 'test.warn',
      msg: 'x',
      ctx: {},
    }))
    expect(v2?.event).toBe('test.warn')

    const v1 = tryParseLogRecord(JSON.stringify({
      ts: '2026-11-21T00:00:00.000Z',
      level: 'warn',
      name: 'api',
      msg: 'x',
      ctx: {},
    }))
    expect(v1?.msg).toBe('x')
    expect(v1?.event).toBeUndefined()
  })
})
