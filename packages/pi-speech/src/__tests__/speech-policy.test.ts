import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { describe, expect, it, vi } from 'vitest'

import { createPolicyClient } from '../speech-policy.js'

const request = 'rjac:lockdown:vocabulary:request:v1'
const reply = 'rjac:lockdown:vocabulary:reply:v1'
const changed = 'rjac:lockdown:vocabulary:changed:v1'

function bus() {
  const listeners = new Map<string, Set<(value: unknown) => void>>()
  const events = {
    on(name: string, callback: (value: unknown) => void) {
      const set = listeners.get(name) ?? new Set()
      set.add(callback)
      listeners.set(name, set)
      return () => set.delete(callback)
    },
    emit(name: string, value: unknown) {
      for (const callback of listeners.get(name) ?? []) callback(value)
    },
  }
  return { events, client: createPolicyClient({ events } as unknown as ExtensionAPI, '/work') }
}

describe('Lockdown vocabulary event client', () => {
  it('fails closed until a correlated responder exists, validates malformed/duplicate replies', () => {
    const { events, client } = bus()
    expect(client.snapshot()).toBeUndefined()
    const off = events.on(request, (payload) => {
      const { id, cwd } = payload as { id: string; cwd: string }
      events.emit(reply, { id, cwd, generation: 'g', scopes: ['/work'], decisions: [] })
    })
    expect(client.snapshot()).toEqual({ generation: 'g', scopes: ['/work'], decisions: [] })
    expect(client.check('g', ['/work/file.ts'])).toBeUndefined()
    expect(client.check('old', [])).toBeUndefined()
    const dup = events.on(request, (payload) => {
      const { id, cwd } = payload as { id: string; cwd: string }
      events.emit(reply, { id, cwd, generation: 'g', scopes: ['/work'], decisions: [] })
    })
    expect(client.snapshot()).toBeUndefined()
    dup()
    off()
    expect(client.snapshot()).toBeUndefined()
  })
  it('only observes changes for the active workspace and detaches listener', () => {
    const { events, client } = bus()
    const callback = vi.fn()
    const off = client.subscribe(callback)
    events.emit(changed, { cwd: '/elsewhere' })
    events.emit(changed, { cwd: '/work' })
    expect(callback).toHaveBeenCalledOnce()
    off()
    events.emit(changed, { cwd: '/work' })
    expect(callback).toHaveBeenCalledOnce()
  })
})
