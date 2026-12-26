import { describe, expect, it } from 'vitest'
import { computePkceChallenge, generateOAuthRandom, isOAuthProvider, PKCE_CHALLENGE_RE, PKCE_VERIFIER_RE } from './oauth.js'

describe('PKCE helpers', () => {
  it('matches the RFC 7636 Appendix B S256 vector', async () => {
    expect(await computePkceChallenge('dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk'))
      .toBe('E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM')
  })

  it('random values are valid verifiers and their challenges match the challenge shape', async () => {
    const a = generateOAuthRandom()
    const b = generateOAuthRandom()
    expect(a).not.toBe(b)
    expect(a).toMatch(PKCE_VERIFIER_RE)
    expect(await computePkceChallenge(a)).toMatch(PKCE_CHALLENGE_RE)
  })

  it('recognises only known providers', () => {
    expect(isOAuthProvider('github')).toBe(true)
    expect(isOAuthProvider('google')).toBe(false)
    expect(isOAuthProvider(undefined)).toBe(false)
  })
})
