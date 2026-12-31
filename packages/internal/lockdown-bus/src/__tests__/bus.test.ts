import { describe, expect, it, vi } from 'vitest'

import {
  type Bus,
  BUS_HASH,
  createClient,
  emitChanged,
  type FileAction,
  type FilePolicy,
  FILES_REQUEST,
  MAX_PATHS,
  MAX_SCOPES,
  respond,
  type Responder,
} from '../index.js'

function mockBus(): Bus {
  const listeners = new Map<string, Set<(value: unknown) => void>>()
  return {
    on(name, callback) {
      const set = listeners.get(name) ?? new Set()
      set.add(callback)
      listeners.set(name, set)
      return () => set.delete(callback)
    },
    emit(name, value) {
      for (const callback of [...(listeners.get(name) ?? [])]) callback(value)
    },
  }
}

function fake(initial: Record<string, { outcome: FilePolicy; target: string | null }> = {}) {
  const table = new Map(Object.entries(initial))
  const state = { cwd: '/work' as string | undefined, generation: 'g1', scopes: ['/work'] }
  const outcome = vi.fn((_action: FileAction, p: string) => table.get(p) ?? { outcome: 'block' as const, target: null })
  const responder: Responder = {
    state: () => (state.cwd === undefined ? undefined : { cwd: state.cwd, generation: state.generation }),
    readScopes: () => state.scopes,
    outcome,
  }
  return { state, responder, outcome }
}

/** A raw responder that claims every request and sets an arbitrary reply. */
function raw(bus: Bus, reply: () => Promise<unknown>) {
  bus.on(FILES_REQUEST, (value) => {
    const request = value as { responders: number; reply?: Promise<unknown> }
    request.responders += 1
    request.reply = reply()
  })
}

const files = {
  '/work/a.ts': { outcome: 'allow' as const, target: '/work/a.ts' },
  '/work/b.ts': { outcome: 'prompt' as const, target: '/work/b.ts' },
  '/work/c.ts': { outcome: 'block' as const, target: '/real/c.ts' },
  '/work/d.ts': { outcome: 'allow' as const, target: '/work/d.ts' },
  '/work/x.ts': { outcome: 'block' as const, target: null },
}
const all = Object.keys(files)

function setup() {
  const bus = mockBus()
  const f = fake(files)
  respond(bus, f.responder)
  return { bus, f, client: createClient(bus, '/work') }
}

describe('lockdown bus', () => {
  it('BUS_HASH is dev from source', () => {
    expect(BUS_HASH).toBe('dev')
  })

  it('returns undefined with no responder or no bus', async () => {
    const client = createClient(mockBus(), '/work')
    expect(await client.readScopes()).toBeUndefined()
    expect(await client.evaluateFiles({ action: 'read', paths: ['/work/a.ts'] })).toBeUndefined()
    const none = createClient(undefined, '/work')
    expect(await none.readScopes()).toBeUndefined()
    expect(await none.canReadFiles(['/work/a.ts'])).toBeUndefined()
  })

  it('answers scopes from a single responder and tracks generation', async () => {
    const { client } = setup()
    expect(client.generation()).toBeUndefined()
    expect(await client.readScopes()).toEqual({ generation: 'g1', scopes: ['/work'] })
    expect(client.generation()).toBe('g1')
  })

  it('treats two responders as ambiguous', async () => {
    const { bus, client } = setup()
    respond(bus, fake().responder)
    expect(await client.readScopes()).toBeUndefined()
  })

  it('does not claim without state or for another cwd', async () => {
    const { f, client } = setup()
    f.state.cwd = undefined
    expect(await client.readScopes()).toBeUndefined()
    f.state.cwd = '/other'
    expect(await client.readScopes()).toBeUndefined()
  })

  it('matches the exact policy and preserves order', async () => {
    const { client } = setup()
    expect(await client.canReadFiles(all)).toEqual([
      { path: '/work/a.ts', target: '/work/a.ts' },
      { path: '/work/d.ts', target: '/work/d.ts' },
    ])
    expect(await client.evaluateFiles({ action: 'write', paths: all, policy: 'prompt' })).toEqual([
      { path: '/work/b.ts', target: '/work/b.ts' },
    ])
    expect(await client.evaluateFiles({ action: 'read', paths: all, policy: 'block' })).toEqual([
      { path: '/work/c.ts', target: '/real/c.ts' },
      { path: '/work/x.ts', target: null },
    ])
    expect(await client.canWriteFiles(['/work/d.ts', '/work/a.ts'])).toHaveLength(2)
  })

  it('honours generation', async () => {
    const { client } = setup()
    expect(await client.canReadFiles(['/work/a.ts'], 'g1')).toEqual([{ path: '/work/a.ts', target: '/work/a.ts' }])
    expect(await client.canReadFiles(['/work/a.ts'], 'old')).toBeUndefined()
  })

  it('reports incompatible on hash mismatch', async () => {
    const bus = mockBus()
    raw(bus, () => Promise.resolve({ incompatible: true }))
    expect(await createClient(bus, '/work').readScopes()).toBe('incompatible')

    const real = mockBus()
    respond(real, fake().responder)
    const request: { busHash: string; cwd: string; query: unknown; responders: number; reply?: Promise<unknown> } = {
      busHash: 'other',
      cwd: '/work',
      query: { kind: 'scopes' },
      responders: 0,
    }
    real.emit(FILES_REQUEST, request)
    expect(request.responders).toBe(1)
    expect(await request.reply).toEqual({ incompatible: true })
  })

  it('answers null for an invalid query', async () => {
    const bus = mockBus()
    respond(bus, fake().responder)
    const request: { busHash: string; cwd: string; query: unknown; responders: number; reply?: Promise<unknown> } = {
      busHash: BUS_HASH,
      cwd: '/work',
      query: { kind: 'evaluate', action: 'delete', paths: [], policy: 'allow' },
      responders: 0,
    }
    bus.emit(FILES_REQUEST, request)
    expect(await request.reply).toBeNull()
  })

  it('rejects malformed replies', async () => {
    const paths = ['/work/a.ts', '/work/b.ts']
    const m = (p: string, target: string | null = p) => ({ path: p, target })
    const cases: Array<() => Promise<unknown>> = [
      () => Promise.resolve({ generation: 'g', matches: [m('/work/zzz.ts')] }),
      () => Promise.resolve({ generation: 'g', matches: [m('/work/b.ts'), m('/work/a.ts')] }),
      () => Promise.resolve({ generation: 'g', matches: [m('/work/a.ts'), m('/work/a.ts')] }),
      () => Promise.resolve({ generation: 'g', matches: [m('/work/a.ts', 'rel/a.ts')] }),
      () => Promise.resolve({ generation: '', matches: [] }),
      () => Promise.reject(new Error('boom')),
      () => Promise.resolve(null),
    ]
    for (const reply of cases) {
      const bus = mockBus()
      raw(bus, reply)
      expect(await createClient(bus, '/work').canReadFiles(paths)).toBeUndefined()
    }
    const bus = mockBus()
    raw(bus, () => Promise.resolve({ generation: 'g', scopes: Array.from({ length: MAX_SCOPES + 1 }, () => '/work') }))
    expect(await createClient(bus, '/work').readScopes()).toBeUndefined()
    const relative = mockBus()
    raw(relative, () => Promise.resolve({ generation: 'g', scopes: ['work'] }))
    expect(await createClient(relative, '/work').readScopes()).toBeUndefined()
  })

  it('rejects too many paths without calling the responder', async () => {
    const { client, f } = setup()
    const paths = Array.from({ length: MAX_PATHS + 1 }, (_, i) => `/work/${i}.ts`)
    expect(await client.canReadFiles(paths)).toBeUndefined()
    expect(f.outcome).not.toHaveBeenCalled()
  })

  it('returns undefined when aborted', async () => {
    const { client } = setup()
    expect(await client.readScopes(AbortSignal.abort())).toBeUndefined()

    const bus = mockBus()
    raw(bus, () => new Promise(() => {}))
    const controller = new AbortController()
    const pending = createClient(bus, '/work').readScopes(controller.signal)
    controller.abort()
    expect(await pending).toBeUndefined()
  })

  it('subscribes to changes for the matching cwd only', () => {
    const bus = mockBus()
    const client = createClient(bus, '/work')
    const callback = vi.fn()
    const off = client.subscribe(callback)
    emitChanged(bus, '/elsewhere', 'x')
    expect(callback).not.toHaveBeenCalled()
    emitChanged(bus, '/work', 'g2')
    expect(callback).toHaveBeenCalledOnce()
    expect(client.generation()).toBe('g2')
    emitChanged(bus, '/work', null)
    expect(client.generation()).toBeUndefined()
    expect(callback).toHaveBeenCalledTimes(2)
    off()
    emitChanged(bus, '/work', 'g3')
    expect(callback).toHaveBeenCalledTimes(2)
    expect(createClient(undefined, '/work').subscribe(callback)).toBeTypeOf('function')
  })

  it('fails closed when outcome() throws', async () => {
    const { client, f } = setup()
    f.outcome.mockImplementation(() => {
      throw new Error('boom')
    })
    expect(await client.canReadFiles(['/work/a.ts'])).toBeUndefined()
  })
})
