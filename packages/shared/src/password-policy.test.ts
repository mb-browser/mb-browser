import { describe, expect, it } from 'vitest'
import { checkPasswordPolicy, PASSWORD_MIN_LENGTH } from './password-policy.js'

describe('checkPasswordPolicy', () => {
  it('requires a non-empty string', () => {
    for (const value of [undefined, null, '', 12345678901234, ['Twelve-Chars1'], {}])
      expect(checkPasswordPolicy(value)).toBe('password_required')
  })

  it('rejects leading or trailing whitespace instead of trimming it', () => {
    for (const value of [' Twelve-Chars-1', 'Twelve-Chars-1 ', 'Twelve-Chars-1\n', '\tTwelve-Chars-1', '             '])
      expect(checkPasswordPolicy(value)).toBe('password_whitespace')
  })

  it('accepts inner whitespace', () => {
    expect(checkPasswordPolicy('correct horse battery')).toBeNull()
  })

  it(`requires at least ${PASSWORD_MIN_LENGTH} characters`, () => {
    expect(PASSWORD_MIN_LENGTH).toBe(12)
    expect(checkPasswordPolicy('a'.repeat(11))).toBe('password_too_short')
    expect(checkPasswordPolicy('a'.repeat(12))).toBeNull()
  })
})
