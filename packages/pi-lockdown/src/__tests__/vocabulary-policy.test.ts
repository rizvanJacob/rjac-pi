import { EventEmitter } from 'node:events'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { defaultLockdownSettings, LegacyLockdownSettingsSchema } from '../schema.js'
import {
  registerVocabularyPolicy,
  VOCABULARY_CHANGED,
  VOCABULARY_REPLY,
  VOCABULARY_REQUEST,
  vocabularyReadAllowed,
  vocabularyScopes,
} from '../vocabulary-policy.js'

let base: string
let cwd: string
let sibling: string
beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), 'vocabulary-policy-')))
  cwd = path.join(base, 'project')
  sibling = path.join(base, 'shared')
  mkdirSync(cwd)
  mkdirSync(sibling)
  writeFileSync(path.join(cwd, '.env'), 'secret')
  writeFileSync(path.join(sibling, 'source.ts'), 'export const allowed = 1')
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

describe('vocabulary read policy', () => {
  it('uses explicit directories, not wildcard / external / exact-file allowances', () => {
    const settings = defaultLockdownSettings()
    if (settings.mode !== 'new') throw new Error('expected new mode')
    settings.allowRead = ['.', '../shared', '../shared/source.ts', '*', ':external', '../*/']
    expect(vocabularyScopes(settings, cwd)).toEqual([cwd, sibling])
    settings.allowRead = ['.', '../shared/source.ts']
    expect(vocabularyScopes(settings, cwd)).toEqual([cwd])
  })

  it('does not promote a subdirectory to its repository root', () => {
    const settings = defaultLockdownSettings()
    if (settings.mode !== 'new') throw new Error('expected new mode')
    mkdirSync(path.join(sibling, 'src'))
    settings.allowRead = ['../shared/src']
    expect(vocabularyScopes(settings, cwd)).toEqual([path.join(sibling, 'src')])
  })

  it('excludes denied (prompt), unavailable and external symlink targets', () => {
    const settings = defaultLockdownSettings()
    expect(vocabularyReadAllowed(settings, cwd, path.join(cwd, '.env'))).toBe(false)
    expect(vocabularyReadAllowed(settings, cwd, path.join(sibling, 'source.ts'))).toBe(false)
    symlinkSync(path.join(sibling, 'source.ts'), path.join(cwd, 'alias.ts'))
    expect(vocabularyReadAllowed(settings, cwd, path.join(cwd, 'alias.ts'))).toBe(false)
  })

  it('preserves specific read allows and legacy warn exclusions', () => {
    const settings = defaultLockdownSettings()
    if (settings.mode !== 'new') throw new Error('expected new mode')
    settings.allowRead = [...settings.allowRead, '../shared', '../shared/source.ts']
    expect(vocabularyReadAllowed(settings, cwd, path.join(sibling, 'source.ts'))).toBe(true)
    const legacy = {
      mode: 'legacy' as const,
      ...LegacyLockdownSettingsSchema.parse({
        fileAccess: { internal: { protected: {}, unprotected: {} }, external: { protected: {}, unprotected: {} } },
      }),
    }
    expect(vocabularyReadAllowed(legacy, cwd, path.join(cwd, '.env'))).toBe(false)
    expect(vocabularyScopes(legacy, cwd)).toEqual([cwd])
  })
})

describe('live vocabulary contract', () => {
  it('responds only when initialized and current; invalidates grants and shutdown without registering tools', () => {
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
    const policy = registerVocabularyPolicy(pi)
    const replies = vi.fn()
    const changes = vi.fn()
    emitter.on(VOCABULARY_REPLY, replies)
    emitter.on(VOCABULARY_CHANGED, changes)
    const send = (extra: Record<string, unknown> = {}) =>
      emitter.emit(VOCABULARY_REQUEST, { id: 'query', cwd, ...extra })
    send()
    expect(replies).not.toHaveBeenCalled()
    const settings = defaultLockdownSettings()
    policy.start(cwd, settings)
    send({ paths: [path.join(cwd, '.env'), path.join(sibling, 'source.ts')] })
    const initial = replies.mock.calls[0]?.[0] as { generation: string; decisions: { allowed: boolean }[] }
    expect(initial.decisions.map((d) => d.allowed)).toEqual([false, false])
    expect(initial.generation).toBeTruthy()
    if (settings.mode !== 'new') throw new Error('expected new mode')
    settings.allowRead = [...settings.allowRead, '../shared']
    policy.changed()
    send({ generation: initial.generation })
    expect(replies).toHaveBeenCalledTimes(1)
    send({ paths: [path.join(sibling, 'source.ts')] })
    expect(replies.mock.calls[1]?.[0]).toMatchObject({ decisions: [{ allowed: true }] })
    expect(changes).toHaveBeenCalledTimes(2)
    send({ cwd: sibling })
    expect(replies).toHaveBeenCalledTimes(2)
    policy.shutdown()
    send()
    expect(replies).toHaveBeenCalledTimes(2)
    expect(registerTool).not.toHaveBeenCalled()
  })
})
