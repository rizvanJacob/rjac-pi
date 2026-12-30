import { beforeEach, describe, expect, it, vi } from 'vitest'

const state = vi.hoisted(() => ({
  merged: {} as Record<string, unknown>,
  options: [] as unknown[],
}))

vi.mock('@earendil-works/pi-coding-agent', () => ({
  getAgentDir: () => '/agent',
  SettingsManager: {
    create: (_cwd: string, _agentDir: string, options: unknown) => {
      state.options.push(options)
      return { getSettings: () => state.merged }
    },
  },
}))

import { loadSettings } from '../config.js'

beforeEach(() => {
  state.merged = {}
  state.options = []
})

describe('pi-speech settings', () => {
  it('reads the speech key from the settings Pi merged, without merging itself', () => {
    state.merged = { speech: { locale: 'en-GB', model: 'p/m', microphone: '2' }, other: { model: 'x/y' } }
    expect(loadSettings('/repo', true)).toEqual({
      config: { locale: 'en-GB', model: 'p/m', microphone: '2' },
      warnings: [],
    })
  })

  it('passes project trust to Pi, which skips workspace settings for untrusted projects', () => {
    loadSettings('/repo', false)
    loadSettings('/repo', true)
    expect(state.options).toEqual([{ projectTrusted: false }, { projectTrusted: true }])
  })

  it('uses defaults when the key is missing, and warns when it is not an object', () => {
    expect(loadSettings('/repo', true)).toEqual({ config: {}, warnings: [] })
    state.merged = { speech: 'en-US' }
    const loaded = loadSettings('/repo', true)
    expect(loaded.config).toEqual({})
    expect(loaded.warnings).toHaveLength(1)
  })

  it('disables an invalid merged value with a warning instead of using another value', () => {
    // The workspace replaced the global model with an invalid one; Pi's merge already chose it.
    state.merged = { speech: { model: 'no-provider', locale: 'en-US' } }
    const loaded = loadSettings('/repo', true)
    expect(loaded.config).toEqual({ locale: 'en-US' })
    expect(loaded.warnings).toEqual(['`speech.model` invalid; cleanup disabled.'])
  })
})
