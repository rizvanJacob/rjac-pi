/**
 * Which terminals this Pi session may reach at all.
 *
 * Two independent signals, each meaning "this agent started it": the address recorded when
 * `hc run` returned it, and the `parent` herdr-core records for a terminal started with `hc run`.
 * The recorded set is exact and survives a busy or unmapped `parent` field; the parent field
 * survives a session reload that empties the set. Either one is enough.
 *
 * Everything else — the person's shells and agents, other sessions' children — is out of reach,
 * for reading as much as for ending.
 */

import { TERMINAL_ID_VAR } from './constants'

const spawned = new Set<string>()

/** Remember a terminal this session started, from `hc run`'s address. */
export function rememberSpawned(address: string): void {
  spawned.add(address)
}

/** Forget one, once `hc rm` has removed its record. */
export function forgetSpawned(address: string): void {
  spawned.delete(address)
}

/** Addresses this session started and has not removed. */
export function spawnedTerminals(): ReadonlySet<string> {
  return spawned
}

/** This terminal's own address inside herdr-core, from the environment the core gave it. */
export function ownAddress(env: Record<string, string | undefined> = process.env): string | undefined {
  const value = env[TERMINAL_ID_VAR]
  return value === undefined || value.length === 0 ? undefined : value
}

/** The pure decision; the caller supplies `parent` from `hc ls --json`. */
export function isOwnChild(input: {
  address: string
  spawned: ReadonlySet<string>
  own: string | undefined
  parent: string | undefined
}): boolean {
  if (input.spawned.has(input.address)) return true
  return input.own !== undefined && input.parent === input.own
}
