import { execFileSync } from 'node:child_process'
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'

import { type FileClient, type ReadScopes } from '@repo/lockdown-bus'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

import { matchNames } from '../matching.js'
import { type GitRun, runGit, scanVocabulary, VocabularyCache } from '../vocab.js'

let base: string
let cwd: string
let other: string

function repo(dir: string) {
  mkdirSync(dir, { recursive: true })
  execFileSync('/usr/bin/git', ['init', '-q'], { cwd: dir })
}
function file(dir: string, name: string, text: string) {
  mkdirSync(path.dirname(path.join(dir, name)), { recursive: true })
  writeFileSync(path.join(dir, name), text)
}
function stage(dir: string, ...files: string[]) {
  execFileSync('/usr/bin/git', ['add', '--', ...files], { cwd: dir })
}

beforeEach(() => {
  base = realpathSync(mkdtempSync(path.join(tmpdir(), 'speech-vocab-')))
  cwd = path.join(base, 'main')
  other = path.join(base, 'shared')
  repo(cwd)
  repo(other)
  file(cwd, '.gitignore', 'ignored.ts\n')
  file(cwd, 'src/auth.ts', 'export function getUserById() {}')
  file(cwd, 'blocked.ts', 'export const deniedSecretName = 1')
  file(cwd, 'ignored.ts', 'export const ignoredUntrackedName = 2')
  file(cwd, 'src/odd[one].ts', 'const literalBracketName = 4')
  file(other, 'shared.ts', 'export class SharedService {}')
  file(other, 'sub/other.ts', 'export function nestedFunction() {}')
  symlinkSync(path.join(other, 'shared.ts'), path.join(cwd, 'alias.ts'))
  stage(cwd, '.gitignore', 'src/auth.ts', 'blocked.ts', 'src/odd[one].ts', 'alias.ts')
  stage(other, 'shared.ts', 'sub/other.ts')
})
afterEach(() => rmSync(base, { recursive: true, force: true }))

function policy(initial = [cwd, other]) {
  let generation = 'one'
  let scopes = initial
  let denied = [path.join(cwd, 'blocked.ts')]
  const listeners = new Set<() => void>()
  const client: FileClient = {
    readScopes: async () => ({ generation, scopes }),
    canReadFiles: async (paths, expected) =>
      expected !== undefined && expected !== generation
        ? undefined
        : paths
            .filter((p) => scopes.some((s) => p === s || p.startsWith(s + path.sep)) && !denied.includes(p))
            .map((p) => ({ path: p, target: realpathSync(p) })),
    canWriteFiles: async () => undefined,
    evaluateFiles: async () => undefined,
    generation: () => generation,
    subscribe(cb) {
      listeners.add(cb)
      return () => {
        listeners.delete(cb)
      }
    },
  }
  return {
    client,
    change(next: string[], extraDenied: string[] = []) {
      scopes = next
      denied = [...denied, ...extraDenied]
      generation += 'x'
      listeners.forEach((fn) => fn())
    },
  }
}

const snap = async (c: FileClient) => (await c.readScopes()) as ReadScopes

describe('Git-backed policy-filtered vocabulary', () => {
  it('only scans authorized literal file operands, excludes denied and ignored and merges repositories', async () => {
    file(cwd, 'binary.ts', 'a\0b')
    const p = policy()
    const seen: { dir: string; args: string[] }[] = []
    const git: GitRun = (dir, args, signal) => {
      seen.push({ dir, args })
      return runGit(dir, args, signal)
    }
    const v = await scanVocabulary(cwd, p.client, await snap(p.client), new AbortController().signal, git)
    expect(v.files.map((f) => f.path)).toEqual(
      expect.arrayContaining(['src/auth.ts', 'src/odd[one].ts', '../shared/shared.ts']),
    )
    expect(v.files.map((f) => f.path)).not.toContain('blocked.ts')
    expect(v.files.map((f) => f.path)).not.toContain('ignored.ts')
    expect(v.files.map((f) => f.path)).not.toContain('alias.ts')
    expect(v.files.map((f) => f.path)).not.toContain('binary.ts')
    expect(v.symbols.map((s) => s.name)).toEqual(
      expect.arrayContaining(['getUserById', 'SharedService', 'literalBracketName']),
    )
    expect(v.symbols.map((s) => s.name)).not.toContain('deniedSecretName')
    expect(v.symbols.map((s) => s.name)).not.toContain('ignoredUntrackedName')
    expect(v.symbols.find((s) => s.name === 'getUserById')?.source).toBe(path.join(cwd, 'src/auth.ts'))
    const greps = seen.filter((call) => call.args.includes('grep'))
    expect(greps.length).toBeGreaterThan(0)
    for (const { args } of greps) {
      expect(args[0]).toBe('--literal-pathspecs')
      const operands = args.slice(args.indexOf('--') + 1)
      expect(operands.length).toBeGreaterThan(0)
      expect(operands).not.toContain('blocked.ts')
      expect(operands).not.toContain('alias.ts')
      expect(operands).not.toContain('.')
    }
    expect(matchNames('please fix get user by id in auth dot ts', v)).toEqual(
      expect.arrayContaining([expect.objectContaining({ name: 'getUserById' })]),
    )
  })

  it('keeps subdirectory scope and skips ordinary non-Git directories', async () => {
    const nonrepo = path.join(base, 'ordinary')
    mkdirSync(nonrepo)
    file(nonrepo, 'other.ts', 'const shouldNotScan=1')
    const p = policy([path.join(other, 'sub'), nonrepo])
    const v = await scanVocabulary(cwd, p.client, await snap(p.client), new AbortController().signal)
    expect(v.symbols.map((s) => s.name)).toEqual(['nestedFunction'])
    expect(v.files.map((f) => f.path)).toEqual(['../shared/sub/other.ts'])
  })

  it('checks and counts each file once when scopes nest, and still scans nested repositories', async () => {
    const p = policy([cwd, path.join(cwd, 'src')])
    const checked: string[] = []
    const counting: FileClient = {
      ...p.client,
      canReadFiles(paths, generation, signal) {
        checked.push(...paths)
        return p.client.canReadFiles(paths, generation, signal)
      },
    }
    const v = await scanVocabulary(cwd, counting, await snap(counting), new AbortController().signal)
    expect(checked.filter((f) => f === path.join(cwd, 'src/auth.ts'))).toHaveLength(1)
    expect(new Set(checked).size).toBe(checked.length)
    expect(v.files.filter((f) => f.path === 'src/auth.ts')).toHaveLength(1)

    // A repository inside another repository, and one inside a non-Git folder.
    const inner = path.join(cwd, 'inner')
    const outer = path.join(base, 'ordinary')
    const deep = path.join(outer, 'deep')
    repo(inner)
    repo(deep)
    file(inner, 'inner.ts', 'export function innerRepoName() {}')
    file(deep, 'deep.ts', 'export function deepRepoName() {}')
    const nested = policy([cwd, inner, outer, deep])
    const all = await scanVocabulary(cwd, nested.client, await snap(nested.client), new AbortController().signal)
    expect(all.symbols.map((s) => s.name)).toEqual(expect.arrayContaining(['innerRepoName', 'deepRepoName']))
  })

  it('never invokes grep on empty eligible operands or when policy responder changes', async () => {
    const p = policy([cwd])
    const candidates = ['src/auth.ts', 'src/odd[one].ts', '.gitignore', 'alias.ts'].map((f) => path.join(cwd, f))
    p.change([cwd], candidates)
    const git = vi.fn<GitRun>(runGit)
    const v = await scanVocabulary(cwd, p.client, await snap(p.client), new AbortController().signal, git)
    expect(v.files).toEqual([])
    expect(git.mock.calls.some(([, args]) => args.includes('grep'))).toBe(false)
  })

  it('get() never waits: warm entry, stale entry during one background rescan, policy change rescans', async () => {
    const p = policy()
    let now = 0
    const git = vi.fn<GitRun>(runGit)
    // One `rev-parse --show-toplevel` in cwd per scan.
    const scans = () => git.mock.calls.filter(([dir, args]) => dir === cwd && args.includes('--show-toplevel')).length
    const cache = new VocabularyCache(cwd, p.client, git, () => now)
    const first = await cache.warm()
    expect(first.symbols.some((s) => s.name === 'SharedService')).toBe(true)
    expect(scans()).toBe(1)
    now = 59_999
    expect(await cache.get()).toBe(first)
    expect(scans()).toBe(1)
    now = 60_001
    // Expired: the old entry comes back at once and exactly one rescan starts.
    expect(await cache.get()).toBe(first)
    expect(await cache.get()).toBe(first)
    await vi.waitFor(() => expect(scans()).toBe(2))
    const refreshed = await cache.warm()
    expect(refreshed).not.toBe(first)
    expect(scans()).toBe(2)
    expect(await cache.get()).toBe(refreshed)
    // A policy change drops the entry and starts one rescan; get() does not wait for it.
    p.change([cwd])
    expect((await cache.get()).files).toEqual([])
    await vi.waitFor(() => expect(scans()).toBe(3))
    const next = await cache.warm()
    expect(scans()).toBe(3)
    expect(next.symbols.some((s) => s.name === 'SharedService')).toBe(false)
    // Earlier snapshots are never mutated by later scans.
    expect(first.symbols.some((s) => s.name === 'SharedService')).toBe(true)
    cache.dispose()
  })

  it('get() before warm-up finishes returns an empty vocabulary without waiting', async () => {
    const p = policy()
    let release!: () => void
    const waiting = new Promise<void>((r) => {
      release = r
    })
    const git = vi.fn<GitRun>(async (dir, args, signal) => {
      await waiting
      return runGit(dir, args, signal)
    })
    const cache = new VocabularyCache(cwd, p.client, git)
    const warming = cache.warm()
    expect((await cache.get()).files).toEqual([])
    release()
    const warmed = await warming
    expect(warmed.files.length).toBeGreaterThan(0)
    expect(await cache.get()).toBe(warmed)
    cache.dispose()
  })

  it('status: scanning while a scan runs, ready with files, none without Lockdown or when policy allows nothing', async () => {
    const p = policy()
    const cache = new VocabularyCache(cwd, p.client)
    expect(cache.status()).toBe('none')
    const warming = cache.warm()
    await Promise.resolve()
    expect(cache.status()).toBe('scanning')
    await warming
    expect(cache.status()).toBe('ready')
    const everything = ['src/auth.ts', 'src/odd[one].ts', '.gitignore', 'alias.ts'].map((f) => path.join(cwd, f))
    p.change([cwd], everything)
    await Promise.resolve()
    expect(cache.status()).toBe('scanning')
    await cache.warm()
    expect(cache.status()).toBe('none')
    cache.dispose()

    // No Lockdown responder: no snapshot, nothing scanned.
    const absent: FileClient = {
      readScopes: async () => undefined,
      canReadFiles: async () => undefined,
      canWriteFiles: async () => undefined,
      evaluateFiles: async () => undefined,
      generation: () => undefined,
      subscribe: () => () => {},
    }
    const skipped = new VocabularyCache(cwd, absent)
    await skipped.warm()
    expect(skipped.status()).toBe('none')
    skipped.dispose()
  })

  it('status: incompatible Lockdown yields an empty vocabulary', async () => {
    const p = policy()
    const client: FileClient = { ...p.client, readScopes: async () => 'incompatible' }
    const cache = new VocabularyCache(cwd, client)
    expect((await cache.warm()).files).toEqual([])
    expect(cache.status()).toBe('incompatible')
    cache.dispose()
  })

  it('single-flight and invalidation during a scan discard its pending snapshot', async () => {
    const p = policy()
    let started!: () => void
    const firstStarted = new Promise<void>((r) => {
      started = r
    })
    let release!: () => void
    const waiting = new Promise<void>((r) => {
      release = r
    })
    const git = vi.fn<GitRun>(async (dir, args, signal) => {
      started()
      await waiting
      return runGit(dir, args, signal)
    })
    const cache = new VocabularyCache(cwd, p.client, git)
    const first = cache.warm()
    const joined = cache.warm()
    await firstStarted
    p.change([cwd])
    release()
    expect((await first).files).toEqual([])
    expect(await joined).toBe(await first)
    cache.dispose()
  })
})
