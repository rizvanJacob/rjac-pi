import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { createClient } from '@repo/lockdown-bus'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { fileOutcome, readScopes, registerFilePolicy } from '../file-policy.js'
import { defaultLockdownSettings, LegacyLockdownSettingsSchema } from '../schema.js'

let base: string
let cwd: string
let sibling: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), 'file-policy-')))
  cwd = path.join(base, 'project')
  sibling = path.join(base, 'shared')
  mkdirSync(cwd)
  mkdirSync(sibling)
  writeFileSync(path.join(cwd, '.env'), 'secret')
  writeFileSync(path.join(cwd, 'plain.ts'), 'export {}')
  writeFileSync(path.join(sibling, 'source.ts'), 'export const allowed = 1')
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

function legacy(unprotected: Record<string, string> = {}) {
  return {
    mode: 'legacy' as const,
    ...LegacyLockdownSettingsSchema.parse({
      fileAccess: { internal: { protected: {}, unprotected }, external: { protected: {}, unprotected: {} } },
    }),
  }
}

describe('file read policy', () => {
  it('uses explicit directories, not wildcard / external / exact-file allowances', () => {
    const settings = defaultLockdownSettings()
    if (settings.mode !== 'new') throw new Error('expected new mode')
    settings.allowRead = ['.', '../shared', '../shared/source.ts', '*', ':external', '../*/']
    expect(readScopes(settings, cwd)).toEqual([cwd, sibling])
    settings.allowRead = ['.', '../shared/source.ts']
    expect(readScopes(settings, cwd)).toEqual([cwd])
  })

  it('does not promote a subdirectory to its repository root', () => {
    const settings = defaultLockdownSettings()
    if (settings.mode !== 'new') throw new Error('expected new mode')
    mkdirSync(path.join(sibling, 'src'))
    settings.allowRead = ['../shared/src']
    expect(readScopes(settings, cwd)).toEqual([path.join(sibling, 'src')])
  })

  it('excludes denied (prompt), unavailable and external symlink targets', () => {
    const settings = defaultLockdownSettings()
    expect(fileOutcome(settings, cwd, path.join(cwd, '.env'), 'read').outcome).toBe('prompt')
    expect(fileOutcome(settings, cwd, path.join(sibling, 'source.ts'), 'read').outcome).toBe('prompt')
    symlinkSync(path.join(sibling, 'source.ts'), path.join(cwd, 'alias.ts'))
    expect(fileOutcome(settings, cwd, path.join(cwd, 'alias.ts'), 'read').outcome).not.toBe('allow')
  })

  it('preserves specific read allows and legacy warn exclusions', () => {
    const settings = defaultLockdownSettings()
    if (settings.mode !== 'new') throw new Error('expected new mode')
    settings.allowRead = [...settings.allowRead, '../shared', '../shared/source.ts']
    expect(fileOutcome(settings, cwd, path.join(sibling, 'source.ts'), 'read').outcome).toBe('allow')
    expect(fileOutcome(legacy(), cwd, path.join(cwd, '.env'), 'read').outcome).not.toBe('allow')
    expect(readScopes(legacy(), cwd)).toEqual([cwd])
  })
})

describe('file write policy', () => {
  it('blocks default denyWrite and allows allowed project files in new mode', () => {
    const settings = defaultLockdownSettings()
    if (settings.mode !== 'new') throw new Error('expected new mode')
    expect(fileOutcome(settings, cwd, path.join(cwd, '.env'), 'write').outcome).toBe('block')
    settings.allowWrite = ['.']
    expect(fileOutcome(settings, cwd, path.join(cwd, 'plain.ts'), 'write').outcome).toBe('allow')
  })

  it('legacy write takes the strictest of write and edit', () => {
    const file = path.join(cwd, 'plain.ts')
    const mixed = legacy({ read: 'allow', write: 'allow', edit: 'warn' })
    expect(fileOutcome(mixed, cwd, file, 'write').outcome).toBe('prompt')
    expect(fileOutcome(mixed, cwd, file, 'read').outcome).toBe('allow')
    expect(fileOutcome(legacy({ read: 'allow', write: 'block', edit: 'allow' }), cwd, file, 'write').outcome).toBe(
      'block',
    )
  })

  it('maps legacy warn to prompt', () => {
    expect(fileOutcome(legacy(), cwd, path.join(cwd, '.env'), 'read').outcome).toBe('prompt')
  })

  // The null-target case is not tested: resolveTarget walks up to / so no input yields null.
})

describe('live file-policy contract', () => {
  it('responds only when initialized and current; invalidates generations and shutdown without registering tools', async () => {
    const emitter = new EventEmitter()
    const registerTool = vi.fn()
    const pi = {
      events: {
        emit: (event: string, value: unknown) => emitter.emit(event, value),
        on: (event: string, listener: (data: unknown) => void) => {
          emitter.on(event, listener)
          return () => emitter.off(event, listener)
        },
      },
      registerTool,
    } as unknown as ExtensionAPI
    const policy = registerFilePolicy(pi)
    const client = createClient(pi.events, cwd)
    const changes = vi.fn()
    client.subscribe(changes)
    const files = [path.join(cwd, '.env'), path.join(sibling, 'source.ts')]

    expect(await client.readScopes()).toBeUndefined()
    const settings = defaultLockdownSettings()
    policy.start(cwd, settings)
    const initial = await client.readScopes()
    expect(initial).toMatchObject({ scopes: [cwd] })
    const generation = (initial as { generation: string }).generation
    expect(await client.canReadFiles(files)).toEqual([])

    if (settings.mode !== 'new') throw new Error('expected new mode')
    settings.allowRead = [...settings.allowRead, '../shared']
    policy.changed()
    expect(changes).toHaveBeenCalledTimes(2)
    expect(await client.canReadFiles(files, generation)).toBeUndefined()
    expect(await client.canReadFiles([files[1] as string])).toHaveLength(1)

    expect(await createClient(pi.events, sibling).readScopes()).toBeUndefined()
    policy.shutdown()
    expect(await client.readScopes()).toBeUndefined()
    expect(client.generation()).toBeUndefined()
    expect(registerTool).not.toHaveBeenCalled()
  })
})
