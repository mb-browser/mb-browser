import { describe, expect, it } from 'vitest'
import { positionalArgs } from './cli-args.js'

const VALUE_FLAGS = ['limit', 'out', 'body']

describe('positionalArgs', () => {
  it('skips the value of a value flag placed before the id', () => {
    expect(positionalArgs(['browsers', 'audit', '--limit', '5', 'browser-id'], VALUE_FLAGS))
      .toEqual(['browsers', 'audit', 'browser-id'])
  })

  it('keeps the next argument after a boolean flag', () => {
    expect(positionalArgs(['login', '--admin', 'alice'], VALUE_FLAGS)).toEqual(['login', 'alice'])
  })

  it('handles --flag=value and trailing flags', () => {
    expect(positionalArgs(['browsers', 'message', '--body=hi there', 'id', '--limit', '3'], VALUE_FLAGS))
      .toEqual(['browsers', 'message', 'id'])
    expect(positionalArgs(['a', '--limit'], VALUE_FLAGS)).toEqual(['a'])
  })

  it('treats everything after -- as positional', () => {
    expect(positionalArgs(['a', '--', '--limit', 'b'], VALUE_FLAGS)).toEqual(['a', '--limit', 'b'])
  })
})
