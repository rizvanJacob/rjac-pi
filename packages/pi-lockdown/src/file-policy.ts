import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import path from 'node:path'

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { emitChanged, type FileAction, type FilePolicy, MAX_SCOPES, respond } from '@repo/lockdown-bus'

import { evaluateFilePath, expandHome, normalizeToolPath, resolveTarget } from './path-policy.js'
import type { LockdownSettings } from './schema.js'
import { isInside } from './utils.js'

const GLOB_META = /[*?[\]{}]/

const RANK: Record<FilePolicy, number> = { allow: 0, prompt: 1, block: 2 }
const LEVEL_OUTCOME: Record<string, FilePolicy> = { allow: 'allow', warn: 'prompt', block: 'block' }

/** Read-only background checks never grant, prompt or use Pi-installation exemptions. */
export function fileOutcome(
  settings: LockdownSettings,
  cwd: string,
  input: string,
  action: FileAction,
): { outcome: FilePolicy; target: string | null } {
  const requested = normalizeToolPath(cwd, input)
  const target = resolveTarget(requested)
  if (target === null) return { outcome: 'block', target: null }
  if (settings.mode === 'new') return { outcome: evaluateFilePath(settings, cwd, input, action).outcome, target }

  // Legacy tool decisions use the supplied path; also check canonical and relative
  // spellings conservatively for an unattended scanner.
  let outcome: FilePolicy = 'allow'
  for (const absolute of [requested, target]) {
    const inside = isInside(cwd, absolute)
    const spelling = inside ? path.relative(cwd, absolute) || '.' : absolute
    const protectedPath = settings.protectedPatterns.some(
      (pattern) => path.matchesGlob(absolute, pattern) || path.matchesGlob(spelling, pattern),
    )
    const access = settings.fileAccess[inside ? 'internal' : 'external'][protectedPath ? 'protected' : 'unprotected']
    const levels = action === 'read' ? [access.read] : [access.write, access.edit]
    for (const level of levels) {
      // Unknown levels fail closed.
      const next = LEVEL_OUTCOME[level] ?? 'block'
      if (RANK[next] > RANK[outcome]) outcome = next
    }
  }
  return { outcome, target }
}

/** No glob expansion, parent promotion, or filesystem-wide discovery. */
export function readScopes(settings: LockdownSettings, cwd: string): string[] {
  const entries = settings.mode === 'new' ? [cwd, ...settings.allowRead] : [cwd]
  const scopes = new Map<string, string>()
  for (const entry of entries) {
    if (scopes.size >= MAX_SCOPES) break
    if (entry === '*' || entry === ':external' || GLOB_META.test(entry)) continue
    const requested = path.resolve(cwd, expandHome(entry))
    try {
      if (!lstatSync(requested).isDirectory() || fileOutcome(settings, cwd, requested, 'read').outcome !== 'allow') {
        continue
      }
      const canonical = resolveTarget(requested)
      if (canonical !== null && !scopes.has(canonical)) scopes.set(canonical, requested)
    } catch {
      // Unavailable entries do not enlarge the scope.
    }
  }
  return [...scopes.values()]
}

/** Session-bound capability for trusted extensions only. No registered agent tools. */
export function registerFilePolicy(pi: ExtensionAPI) {
  let current: { cwd: string; settings: LockdownSettings; generation: string } | undefined
  const bus = pi.events
  const unsubscribe = bus
    ? respond(bus, {
        state: () => current && { cwd: current.cwd, generation: current.generation },
        readScopes: () => (current ? readScopes(current.settings, current.cwd) : []),
        outcome: (action, p) =>
          current ? fileOutcome(current.settings, current.cwd, p, action) : { outcome: 'block', target: null },
      })
    : undefined

  function changed() {
    if (!current) return
    current.generation = randomUUID()
    emitChanged(bus, current.cwd, current.generation)
  }

  return {
    start(cwd: string, settings: LockdownSettings) {
      current = { cwd: path.resolve(cwd), settings, generation: randomUUID() }
      emitChanged(bus, current.cwd, current.generation)
    },
    update(settings: LockdownSettings) {
      if (current) current.settings = settings
      changed()
    },
    changed,
    shutdown() {
      const cwd = current?.cwd
      current = undefined
      if (cwd) emitChanged(bus, cwd, null)
      unsubscribe?.()
    },
  }
}
