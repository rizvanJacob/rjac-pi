import { describe, expect, it } from 'vitest'

import { RESULT_END, RESULT_START } from './constants'
import {
  envPrefix,
  extractAddress,
  extractResult,
  extractTerminals,
  isValidAddress,
  stripAnsi,
  truncate,
  withEnv,
} from './hc'

describe('isValidAddress', () => {
  it('accepts the three forms hc takes: id, name, machine/id', () => {
    expect(isValidAddress('t3')).toBe(true)
    expect(isValidAddress('t1z')).toBe(true) // core ids are not decimal: t1z, t2b
    expect(isValidAddress('review')).toBe(true)
    expect(isValidAddress('vps/t7')).toBe(true)
  })

  it('rejects anything that is not one token', () => {
    expect(isValidAddress('t3; rm -rf /')).toBe(false)
    expect(isValidAddress('vps/t7 extra')).toBe(false)
    expect(isValidAddress('a/b/c')).toBe(false)
    expect(isValidAddress('')).toBe(false)
  })
})

describe('stripAnsi', () => {
  it('removes CSI and OSC sequences', () => {
    expect(stripAnsi('\u001b[31mred\u001b[0m')).toBe('red')
    expect(stripAnsi('a\u001b]0;title\u0007b')).toBe('ab')
  })
})

describe('extractResult', () => {
  it('reads the sentinel block', () => {
    const screen = `noise\n${RESULT_START}\nthe answer\n${RESULT_END}\nmore`
    expect(extractResult(screen)).toBe('the answer')
  })

  it('falls back to the last non-empty lines', () => {
    expect(extractResult('a\n\nb\n   \nc\n')).toBe('a\nb\nc')
  })
})

describe('extractTerminals', () => {
  it('accepts an array or a wrapper object, and rejects junk', () => {
    expect(extractTerminals('[{"address":"t1"}]')).toEqual([{ address: 't1' }])
    expect(extractTerminals('{"terminals":[{"address":"t2"}]}')).toEqual([{ address: 't2' }])
    expect(extractTerminals('not json')).toEqual([])
  })
})

describe('extractAddress', () => {
  it('reads the address field, else the first terminal id', () => {
    expect(extractAddress('{"address":"t4"}')).toBe('t4')
    expect(extractAddress('{"terminal":{"id":"t5"}}')).toBe('t5')
    expect(extractAddress('started t6 ok')).toBe('t6')
    expect(extractAddress('nothing here')).toBeUndefined()
  })
})

describe('envPrefix / withEnv', () => {
  const env = {
    NODE_OPTIONS: '--use-system-ca',
    PLATFORM_AI_API_KEY: 'default-key',
    PLATFORM_AI_API_KEY_TEAM: 'team-key',
    EMPTY: '',
  }

  it('forwards exactly the named variables, skipping unset and empty ones', () => {
    expect(envPrefix(['NODE_OPTIONS', 'MISSING', 'EMPTY'], env)).toEqual([
      '/usr/bin/env',
      'NODE_OPTIONS=--use-system-ca',
    ])
  })

  it('expands a trailing * across every matching variable', () => {
    expect(envPrefix(['PLATFORM_AI_API_KEY*'], env)).toEqual([
      '/usr/bin/env',
      'PLATFORM_AI_API_KEY=default-key',
      'PLATFORM_AI_API_KEY_TEAM=team-key',
    ])
  })

  it('adds no prefix when there is nothing to forward', () => {
    expect(envPrefix([], env)).toEqual([])
    expect(envPrefix(['MISSING'], env)).toEqual([])
    expect(withEnv('pi', ['--x'], [], env)).toEqual(['pi', '--x'])
  })

  it('puts the prefix in front of the program', () => {
    expect(withEnv('pi', ['--x'], ['NODE_OPTIONS'], env)).toEqual([
      '/usr/bin/env',
      'NODE_OPTIONS=--use-system-ca',
      'pi',
      '--x',
    ])
  })
})

describe('truncate', () => {
  it('caps the text and says how much was dropped', () => {
    expect(truncate('abcdef', 3)).toBe('abc\n... [truncated 3 characters]')
    expect(truncate('abc', 3)).toBe('abc')
  })
})
