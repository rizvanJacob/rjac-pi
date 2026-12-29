import { randomUUID } from 'node:crypto'
import path from 'node:path'

import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

const REQUEST = 'rjac:lockdown:vocabulary:request:v1'
const REPLY = 'rjac:lockdown:vocabulary:reply:v1'
const CHANGED = 'rjac:lockdown:vocabulary:changed:v1'

export interface ReadDecision {
  path: string
  allowed: boolean
  target: string | null
}
export interface PolicySnapshot {
  generation: string
  scopes: string[]
  decisions: ReadDecision[]
}

export interface PolicyClient {
  snapshot(): PolicySnapshot | undefined
  check(generation: string, paths: string[]): PolicySnapshot | undefined
  subscribe(callback: () => void): () => void
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

/** Pi's event bus delivers synchronous handlers. Reject absent, ambiguous or malformed responders. */
export function createPolicyClient(pi: ExtensionAPI, cwd: string): PolicyClient {
  const normalized = path.resolve(cwd)
  const bus = pi.events
  function request(generation?: string, paths: string[] = []): PolicySnapshot | undefined {
    if (!bus) return undefined
    const id = randomUUID()
    const replies: unknown[] = []
    const off = bus.on(REPLY, (data) => {
      if (record(data) && data.id === id) replies.push(data)
    })
    try {
      bus.emit(REQUEST, { id, cwd: normalized, ...(generation ? { generation } : {}), paths })
    } finally {
      off()
    }
    if (replies.length !== 1) return undefined
    const reply = replies[0]
    if (
      !record(reply) ||
      reply.cwd !== normalized ||
      typeof reply.generation !== 'string' ||
      !reply.generation ||
      (generation !== undefined && reply.generation !== generation) ||
      !Array.isArray(reply.scopes) ||
      reply.scopes.length > 16 ||
      !reply.scopes.every((scope: unknown) => typeof scope === 'string' && path.isAbsolute(scope)) ||
      !Array.isArray(reply.decisions) ||
      reply.decisions.length !== paths.length
    )
      return undefined
    const decisions: ReadDecision[] = []
    for (let i = 0; i < paths.length; i++) {
      const d: unknown = reply.decisions[i]
      if (
        !record(d) ||
        d.path !== paths[i] ||
        typeof d.path !== 'string' ||
        typeof d.allowed !== 'boolean' ||
        (d.target !== null && (typeof d.target !== 'string' || !path.isAbsolute(d.target)))
      )
        return undefined
      decisions.push({ path: d.path, allowed: d.allowed, target: d.target })
    }
    return { generation: reply.generation, scopes: reply.scopes as string[], decisions }
  }
  return {
    snapshot: () => request(),
    check: (generation, paths) => request(generation, paths),
    subscribe: (callback) =>
      bus?.on(CHANGED, (data) => {
        if (record(data) && data.cwd === normalized) callback()
      }) ?? (() => {}),
  }
}
