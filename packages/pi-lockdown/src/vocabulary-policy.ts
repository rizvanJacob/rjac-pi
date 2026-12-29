import { randomUUID } from 'node:crypto'
import { lstatSync } from 'node:fs'
import path from 'node:path'

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

import { evaluateFilePath, expandHome, normalizeToolPath, resolveTarget } from './path-policy.js'
import type { LockdownSettings } from './schema.js'
import { isInside } from './utils.js'

export const VOCABULARY_REQUEST = 'rjac:lockdown:vocabulary:request:v1'
export const VOCABULARY_REPLY = 'rjac:lockdown:vocabulary:reply:v1'
export const VOCABULARY_CHANGED = 'rjac:lockdown:vocabulary:changed:v1'

const MAX_PATHS = 256
const MAX_SCOPES = 16
const GLOB_META = /[*?[\]{}]/

type PolicyRequest = { id: string; cwd: string; paths?: string[]; generation?: string }

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isPolicyRequest(value: unknown): value is PolicyRequest {
  return (
    isRecord(value) &&
    typeof value.id === 'string' &&
    value.id.length <= 128 &&
    typeof value.cwd === 'string' &&
    (value.generation === undefined || typeof value.generation === 'string') &&
    (value.paths === undefined ||
      (Array.isArray(value.paths) &&
        value.paths.length <= MAX_PATHS &&
        value.paths.every((p: unknown) => typeof p === 'string' && p.length <= 8192 && !p.includes('\0'))))
  )
}

/** Read-only background checks never grant, prompt or use Pi-installation exemptions. */
export function vocabularyReadAllowed(settings: LockdownSettings, cwd: string, input: string): boolean {
  if (settings.mode === 'new') return evaluateFilePath(settings, cwd, input, 'read').outcome === 'allow'

  const requested = normalizeToolPath(cwd, input)
  const target = resolveTarget(requested)
  if (target === null) return false
  // Legacy tool decisions use the supplied path; also check canonical and relative
  // spellings conservatively for an unattended scanner.
  return [requested, target].every((absolute) => {
    const inside = isInside(cwd, absolute)
    const spelling = inside ? path.relative(cwd, absolute) || '.' : absolute
    const protectedPath = settings.protectedPatterns.some(
      (pattern) => path.matchesGlob(absolute, pattern) || path.matchesGlob(spelling, pattern),
    )
    return (
      settings.fileAccess[inside ? 'internal' : 'external'][protectedPath ? 'protected' : 'unprotected'].read ===
      'allow'
    )
  })
}

/** No glob expansion, parent promotion, or filesystem-wide discovery. */
export function vocabularyScopes(settings: LockdownSettings, cwd: string): string[] {
  const entries = settings.mode === 'new' ? [cwd, ...settings.allowRead] : [cwd]
  const scopes = new Map<string, string>()
  for (const entry of entries) {
    if (scopes.size >= MAX_SCOPES) break
    if (entry === '*' || entry === ':external' || GLOB_META.test(entry)) continue
    const requested = path.resolve(cwd, expandHome(entry))
    try {
      if (!lstatSync(requested).isDirectory() || !vocabularyReadAllowed(settings, cwd, requested)) continue
      const canonical = resolveTarget(requested)
      if (canonical !== null && !scopes.has(canonical)) scopes.set(canonical, requested)
    } catch {
      // Unavailable entries do not enlarge the scope.
    }
  }
  return [...scopes.values()]
}

/** Session-bound capability for trusted extensions only. No registered agent tools. */
export function registerVocabularyPolicy(pi: ExtensionAPI) {
  let current: { cwd: string; settings: LockdownSettings; generation: string } | undefined
  const bus = pi.events
  const unsubscribe = bus?.on(VOCABULARY_REQUEST, (value) => {
    if (!current || !isPolicyRequest(value) || path.resolve(value.cwd) !== current.cwd) return
    const { cwd, settings, generation } = current
    if (value.generation !== undefined && value.generation !== generation) return
    const reply = {
      id: value.id,
      cwd,
      generation,
      scopes: vocabularyScopes(settings, cwd),
      decisions: (value.paths ?? []).map((input) => {
        const requested = normalizeToolPath(cwd, input)
        const target = resolveTarget(requested)
        return { path: input, allowed: target !== null && vocabularyReadAllowed(settings, cwd, input), target }
      }),
    }
    bus.emit(VOCABULARY_REPLY, reply)
  })

  function changed() {
    if (!current) return
    current.generation = randomUUID()
    bus?.emit(VOCABULARY_CHANGED, { cwd: current.cwd, generation: current.generation })
  }

  return {
    start(cwd: string, settings: LockdownSettings) {
      current = { cwd: path.resolve(cwd), settings, generation: randomUUID() }
      bus?.emit(VOCABULARY_CHANGED, { cwd: current.cwd, generation: current.generation })
    },
    update(settings: LockdownSettings) {
      if (current) current.settings = settings
      changed()
    },
    changed,
    shutdown() {
      const cwd = current?.cwd
      current = undefined
      if (cwd) bus?.emit(VOCABULARY_CHANGED, { cwd, generation: null })
      unsubscribe?.()
    },
  }
}
