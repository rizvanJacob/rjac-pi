/* eslint-disable no-control-regex -- Reject unsafe terminal and path control characters explicitly. */
import { execFile } from 'node:child_process'
import { lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { promisify } from 'node:util'

import { spokenWords } from './matching.js'
import type { PolicyClient, PolicySnapshot } from './speech-policy.js'

export interface VocabularyFile {
  path: string
  source: string
}
export interface VocabularySymbol extends VocabularyFile {
  name: string
}
export interface Vocabulary {
  files: VocabularyFile[]
  symbols: VocabularySymbol[]
  localHints: string[]
}

export type VocabularyStatus = 'scanning' | 'ready' | 'none'

export function emptyVocabulary(): Vocabulary {
  return { files: [], symbols: [], localHints: [] }
}

const run = promisify(execFile)
const MAX_FILES = 5000
const MAX_SYMBOLS = 3000
const BATCH = 128
const SCAN_TIMEOUT = 8000
const TTL = 60_000
const DECL =
  '(function|class|interface|type|enum|const|let|var|def|fn|func|struct|trait|impl|module|object)[[:space:]]+[A-Za-z_$][A-Za-z0-9_$]{2,}'
const DECL_PARSE =
  /^(?:function|class|interface|type|enum|const|let|var|def|fn|func|struct|trait|impl|module|object)\s+([A-Za-z_$][A-Za-z0-9_$]{2,79})$/
const EXCLUDED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  'coverage',
  'vendor',
  '.next',
  '.turbo',
  '.cache',
  'target',
])
const TEXT_NAME =
  /(?:\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|swift|c|h|cpp|hpp|cs|rb|php|scala|sh|sql|lua|zig|vue|svelte|json|jsonc|yaml|yml|toml|ini|xml|html|css|scss|md|mdx|txt|proto|graphql|tf|tfvars|gradle|properties|cfg|env|dockerfile|gitignore|gitattributes)|(?:^|\/)(?:Dockerfile|Makefile|README|LICENSE))$/i
const CODE_NAME =
  /\.(?:ts|tsx|js|jsx|mjs|cjs|py|rs|go|java|kt|swift|c|h|cpp|hpp|cs|rb|php|scala|sh|sql|lua|zig|vue|svelte)$/i

export type GitRun = (cwd: string, args: string[], signal: AbortSignal) => Promise<string>

export const runGit: GitRun = async (cwd, args, signal) => {
  signal.throwIfAborted()
  // Do not inherit process-level overrides for Git's worktree, index, config, etc.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_')))
  try {
    const result = await run(
      '/usr/bin/git',
      ['-c', 'core.fsmonitor=false', '-c', 'grep.fallbackToNoIndex=false', ...args],
      {
        cwd,
        env,
        signal,
        timeout: 4000,
        maxBuffer: 4 * 1024 * 1024,
        encoding: 'utf8',
      },
    )
    return result.stdout
  } catch (error) {
    signal.throwIfAborted()
    if (args.includes('grep') && (error as { code?: unknown }).code === 1) return ''
    throw error
  }
}

function inside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate)
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}
function validRelative(value: string): boolean {
  return (
    value.length > 0 &&
    value.length <= 1024 &&
    !path.isAbsolute(value) &&
    !/[\x00-\x1f\x7f]/.test(value) &&
    value.split('/').every((part) => !!part && part !== '.' && part !== '..' && !EXCLUDED_DIRS.has(part))
  )
}

/** Skip symlinks at any path component; confirm the authorized canonical target. */
function regularSource(scope: string, canonicalScope: string, relative: string, allowedTarget: string): boolean {
  try {
    const source = path.resolve(scope, relative)
    if (!inside(scope, source) || !inside(canonicalScope, allowedTarget)) return false
    let next = scope
    const parts = relative.split('/')
    for (const [i, part] of parts.entries()) {
      next = path.join(next, part)
      const info = lstatSync(next)
      if (i === parts.length - 1 ? !info.isFile() : !info.isDirectory()) return false
    }
    return realpathSync(source) === allowedTarget && path.resolve(canonicalScope, relative) === allowedTarget
  } catch {
    return false
  }
}

/** Git selects candidates. Lockdown authorizes the exact paths before any content search. */
export async function scanVocabulary(
  cwd: string,
  policy: PolicyClient,
  snapshot: PolicySnapshot,
  signal: AbortSignal,
  git: GitRun = runGit,
): Promise<Vocabulary> {
  const abort = AbortSignal.any([signal, AbortSignal.timeout(SCAN_TIMEOUT)])
  const result: Vocabulary = { files: [], symbols: [], localHints: [] }
  const seen = new Set<string>()
  const counts = new Map<string, VocabularySymbol & { count: number }>()
  // Nested scopes list the same files again; check and count each one once.
  const listedPaths = new Set<string>()
  // Bound candidate checks even when every candidate is denied.
  let candidatesLeft = MAX_FILES
  try {
    for (const scope of snapshot.scopes) {
      abort.throwIfAborted()
      if (candidatesLeft <= 0) break
      try {
        const checked = policy.check(snapshot.generation, [scope])
        if (!checked) return emptyVocabulary()
        const scopeDecision = checked.decisions[0]
        if (!scopeDecision?.allowed || !scopeDecision.target || !lstatSync(scope).isDirectory()) {
          continue
        }
        const canonicalScope = realpathSync(scope)
        if (canonicalScope !== scopeDecision.target) {
          continue
        }
        const repo = (await git(scope, ['rev-parse', '--show-toplevel'], abort)).trim()
        if (!path.isAbsolute(repo) || !inside(realpathSync(repo), canonicalScope)) {
          continue
        }
        const listed = (await git(scope, ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], abort))
          .split('\0')
          .filter(Boolean)
        const candidates = [...new Set(listed)]
          .filter((name) => validRelative(name) && TEXT_NAME.test(name) && !listedPaths.has(path.resolve(scope, name)))
          .slice(0, candidatesLeft)
        candidatesLeft -= candidates.length
        for (const name of candidates) listedPaths.add(path.resolve(scope, name))
        result.localHints.push(path.basename(scope))
        try {
          const branch = (await git(scope, ['rev-parse', '--abbrev-ref', 'HEAD'], abort)).trim()
          if (branch !== 'HEAD' && branch.length <= 128 && !/[\x00-\x1f\x7f]/.test(branch)) {
            result.localHints.push(...branch.split(/[/_.-]+/).filter((word) => word.length >= 4))
          }
        } catch {
          /* Optional local hint only. */
        }

        for (let offset = 0; offset < candidates.length; offset += BATCH) {
          abort.throwIfAborted()
          const batch = candidates.slice(offset, offset + BATCH)
          const paths = batch.map((relative) => path.resolve(scope, relative))
          const reply = policy.check(snapshot.generation, paths)
          if (!reply) return emptyVocabulary()
          const approved = new Map<string, VocabularyFile>()
          for (const [index, relative] of batch.entries()) {
            const source = paths[index]
            const decision = reply.decisions[index]
            if (
              !source ||
              !decision?.allowed ||
              !decision.target ||
              !regularSource(scope, canonicalScope, relative, decision.target)
            ) {
              continue
            }
            if (seen.has(decision.target)) continue
            const file = { source: decision.target, path: path.relative(cwd, source).split(path.sep).join('/') }
            approved.set(relative, file)
          }
          if (approved.size === 0) continue // Never invoke an unscoped grep.
          try {
            // Git's binary classifier, with exact allowed operands. No file content is emitted.
            const textPaths = new Set(
              (
                await git(
                  scope,
                  ['--literal-pathspecs', 'grep', '-z', '-I', '-l', '--untracked', '-e', '^', '--', ...approved.keys()],
                  abort,
                )
              ).split('\0'),
            )
            const code = new Map<string, VocabularyFile>()
            for (const [relative, file] of approved) {
              if (!textPaths.has(relative) && lstatSync(file.source).size !== 0) continue
              if (seen.has(file.source)) continue
              seen.add(file.source)
              result.files.push(file)
              if (CODE_NAME.test(relative) && textPaths.has(relative)) code.set(relative, file)
            }
            if (!code.size) continue
            const matches = await git(
              scope,
              ['--literal-pathspecs', 'grep', '-z', '-I', '-o', '-E', '--untracked', '-e', DECL, '--', ...code.keys()],
              abort,
            )
            for (const line of matches.split('\n')) {
              const delimiter = line.indexOf('\0')
              if (delimiter < 0) continue
              const file = code.get(line.slice(0, delimiter))
              const symbol = DECL_PARSE.exec(line.slice(delimiter + 1))?.[1]
              if (
                !file ||
                !symbol ||
                symbol.length < 4 ||
                /^(this|self|true|false|null|undefined|async|await|return|export|default)$/.test(symbol)
              )
                continue
              const key = `${file.source}\0${symbol}`
              const existing = counts.get(key)
              if (existing) existing.count++
              else if (counts.size < MAX_SYMBOLS * 2) counts.set(key, { ...file, name: symbol, count: 1 })
            }
          } catch {
            /* Skip: a partial vocabulary is still usable. */
          }
        }
      } catch {
        /* Skip: a partial vocabulary is still usable. */
      }
    }
  } catch {
    /* Skip: a partial vocabulary is still usable. */
  }
  // Collection consistency check, not an outbound model check. Permission changes
  // during this scan invalidate the entire result; recording snapshots are retained.
  if (signal.aborted || policy.snapshot()?.generation !== snapshot.generation) return emptyVocabulary()
  const weight = (v: { name: string; count: number }) =>
    v.count * (spokenWords(v.name, false).length > 1 ? 4 : v.name.length >= 7 ? 1 : 0.25)
  result.symbols = [...counts.values()]
    .sort((a, b) => weight(b) - weight(a))
    .slice(0, MAX_SYMBOLS)
    .map(({ name, path, source }) => ({ name, path, source }))
  result.localHints = [...new Set(result.localHints)].slice(0, 30)
  return result
}

interface CacheEntry {
  at: number
  generation: string
  vocabulary: Vocabulary
}
interface Pending {
  generation: string
  controller: AbortController
  promise: Promise<Vocabulary>
}

/** Session-local cache. Recordings never wait: they get the current entry while any rescan runs in the background. */
export class VocabularyCache {
  private entry: CacheEntry | undefined
  private pending: Pending | undefined
  private unsubscribe: () => void
  private disposed = false

  constructor(
    private readonly cwd: string,
    private readonly policy: PolicyClient,
    private readonly git: GitRun = runGit,
    private readonly now = Date.now,
  ) {
    this.unsubscribe = policy.subscribe(() => {
      this.invalidate()
      void this.warm()
    })
  }

  invalidate() {
    this.entry = undefined
    this.pending?.controller.abort()
    this.pending = undefined
  }

  warm(): Promise<Vocabulary> {
    if (this.disposed) return Promise.resolve(emptyVocabulary())
    const snapshot = this.policy.snapshot()
    if (!snapshot) return Promise.resolve(emptyVocabulary())
    if (this.entry?.generation === snapshot.generation && this.now() - this.entry.at < TTL)
      return Promise.resolve(this.entry.vocabulary)
    if (this.pending?.generation === snapshot.generation) return this.pending.promise
    // Keep the expired entry: get() serves it until this rescan lands.
    this.pending?.controller.abort()
    const controller = new AbortController()
    const generation = snapshot.generation
    const promise = scanVocabulary(this.cwd, this.policy, snapshot, controller.signal, this.git)
      .catch(() => emptyVocabulary())
      .then((vocabulary) => {
        const valid = !controller.signal.aborted && !this.disposed && this.policy.snapshot()?.generation === generation
        if (this.pending?.controller === controller) {
          this.pending = undefined
          if (valid) this.entry = { at: this.now(), generation, vocabulary }
        }
        return valid ? vocabulary : emptyVocabulary()
      })
    this.pending = { generation, controller, promise }
    return promise
  }

  /** Current entry for this policy generation (empty before the first scan); starts a rescan if missing or expired. */
  get(): Promise<Vocabulary> {
    const generation = this.policy.snapshot()?.generation
    const entry = this.entry?.generation === generation ? this.entry : undefined
    if (!entry || this.now() - entry.at >= TTL) void this.warm()
    return Promise.resolve(entry?.vocabulary ?? emptyVocabulary())
  }

  /** Live state for display: a scan in progress, a non-empty current entry, or nothing usable. */
  status(): VocabularyStatus {
    if (this.pending) return 'scanning'
    const vocabulary =
      this.entry?.generation === this.policy.snapshot()?.generation ? this.entry?.vocabulary : undefined
    return vocabulary && (vocabulary.files.length || vocabulary.symbols.length) ? 'ready' : 'none'
  }

  dispose() {
    this.disposed = true
    this.unsubscribe()
    this.invalidate()
  }
}
