import path from 'node:path'

export const FILES_REQUEST = 'rjac:lockdown:files:request'
export const FILES_CHANGED = 'rjac:lockdown:files:changed'
export const MAX_PATHS = 256
export const MAX_SCOPES = 16

declare const __LOCKDOWN_BUS_HASH__: string | undefined
/** Injected by the bundler; 'dev' when loaded from source (both sides then share this file). */
export const BUS_HASH: string = typeof __LOCKDOWN_BUS_HASH__ === 'string' ? __LOCKDOWN_BUS_HASH__ : 'dev'

export type FileAction = 'read' | 'write'
export type FilePolicy = 'allow' | 'prompt' | 'block'
/** target is the canonical path; null only when it could not be resolved (always a 'block' outcome). */
export interface FileMatch {
  path: string
  target: string | null
}
export interface ReadScopes {
  generation: string
  scopes: string[]
}
/** Structural match for Pi's EventBus (`pi.events`). */
export interface Bus {
  emit(channel: string, data: unknown): void
  on(channel: string, handler: (data: unknown) => void): () => void
}
export type Incompatible = 'incompatible'

export interface Responder {
  /** Current session; undefined before start / after shutdown (then requests are not claimed). */
  state(): { cwd: string; generation: string } | undefined
  readScopes(): string[]
  outcome(action: FileAction, path: string): { outcome: FilePolicy; target: string | null }
}

export interface EvaluateOptions {
  action: FileAction
  paths: string[]
  policy?: FilePolicy
  generation?: string
  signal?: AbortSignal
}
export interface FileClient {
  readScopes(signal?: AbortSignal): Promise<ReadScopes | Incompatible | undefined>
  evaluateFiles(options: EvaluateOptions): Promise<FileMatch[] | Incompatible | undefined>
  canReadFiles(
    paths: string[],
    generation?: string,
    signal?: AbortSignal,
  ): Promise<FileMatch[] | Incompatible | undefined>
  canWriteFiles(
    paths: string[],
    generation?: string,
    signal?: AbortSignal,
  ): Promise<FileMatch[] | Incompatible | undefined>
  /** Latest generation seen in a valid reply or change event; undefined initially or after a null change. */
  generation(): string | undefined
  subscribe(callback: () => void): () => void
}

type Query =
  | { kind: 'scopes' }
  | { kind: 'evaluate'; action: FileAction; paths: string[]; policy: FilePolicy; generation?: string }

interface BusRequest {
  busHash: string
  cwd: string
  query: Query
  responders: number
  reply?: Promise<unknown>
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function isQuery(value: unknown): value is Query {
  if (!isRecord(value)) return false
  if (value.kind === 'scopes') return true
  return (
    value.kind === 'evaluate' &&
    (value.action === 'read' || value.action === 'write') &&
    (value.policy === 'allow' || value.policy === 'prompt' || value.policy === 'block') &&
    (value.generation === undefined || typeof value.generation === 'string') &&
    Array.isArray(value.paths) &&
    value.paths.length <= MAX_PATHS &&
    value.paths.every((p: unknown) => typeof p === 'string' && p.length <= 8192 && !p.includes('\0'))
  )
}

export function respond(bus: Bus, responder: Responder): () => void {
  return bus.on(FILES_REQUEST, (value) => {
    if (!isRecord(value) || typeof value.cwd !== 'string' || typeof value.responders !== 'number') return
    const state = responder.state()
    if (!state || path.resolve(value.cwd) !== state.cwd) return
    const request = value as unknown as BusRequest
    request.responders += 1
    const compute = (): unknown => {
      if (request.busHash !== BUS_HASH) return { incompatible: true }
      const query: unknown = request.query
      if (!isQuery(query)) return null
      if (query.kind === 'scopes') {
        return { generation: state.generation, scopes: responder.readScopes().slice(0, MAX_SCOPES) }
      }
      if (query.generation !== undefined && query.generation !== state.generation) {
        return { generation: state.generation, matches: [] }
      }
      const matches: FileMatch[] = []
      for (const p of query.paths) {
        const result = responder.outcome(query.action, p)
        if (result.outcome === query.policy) matches.push({ path: p, target: result.target })
      }
      return { generation: state.generation, matches }
    }
    request.reply = new Promise((resolve) => resolve(compute()))
  })
}

export function emitChanged(bus: Bus | undefined, cwd: string, generation: string | null): void {
  bus?.emit(FILES_CHANGED, { cwd, generation })
}

function validScopes(value: unknown): value is string[] {
  return (
    Array.isArray(value) &&
    value.length <= MAX_SCOPES &&
    value.every((s: unknown) => typeof s === 'string' && path.isAbsolute(s))
  )
}

/** Matches must be an in-order, duplicate-free subsequence of the requested paths. */
function validMatches(value: unknown, requested: string[]): FileMatch[] | undefined {
  if (!Array.isArray(value)) return undefined
  const matches: FileMatch[] = []
  let index = 0
  for (const item of value as unknown[]) {
    if (!isRecord(item) || typeof item.path !== 'string') return undefined
    const { target } = item
    if (target !== null && !(typeof target === 'string' && path.isAbsolute(target))) return undefined
    while (index < requested.length && requested[index] !== item.path) index++
    if (index >= requested.length) return undefined
    index++
    matches.push({ path: item.path, target })
  }
  return matches
}

export function createClient(bus: Bus | undefined, cwd: string): FileClient {
  const normalized = path.resolve(cwd)
  let latest: string | undefined

  async function request(query: Query, signal?: AbortSignal): Promise<unknown> {
    if (!bus || signal?.aborted) return undefined
    if (query.kind === 'evaluate' && query.paths.length > MAX_PATHS) return undefined
    const message: BusRequest = { busHash: BUS_HASH, cwd: normalized, query, responders: 0 }
    bus.emit(FILES_REQUEST, message)
    if (message.responders !== 1 || !message.reply) return undefined

    let onAbort: (() => void) | undefined
    const aborted = new Promise<undefined>((resolve) => {
      onAbort = () => resolve(undefined)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
    let reply: unknown
    try {
      reply = await Promise.race([message.reply, aborted])
    } catch {
      return undefined
    } finally {
      if (onAbort) signal?.removeEventListener('abort', onAbort)
    }
    if (isRecord(reply) && reply.incompatible === true) return 'incompatible' satisfies Incompatible
    if (!isRecord(reply) || typeof reply.generation !== 'string' || reply.generation === '') return undefined
    if (query.kind === 'evaluate' && query.generation !== undefined && query.generation !== reply.generation) {
      return undefined
    }
    return reply
  }

  async function evaluateFiles(options: EvaluateOptions) {
    const { action, paths, policy = 'allow', generation, signal } = options
    const query: Query = { kind: 'evaluate', action, paths, policy }
    if (generation !== undefined) query.generation = generation
    const reply = await request(query, signal)
    if (reply === 'incompatible' || reply === undefined) return reply
    const { generation: replyGeneration, matches } = reply as Record<string, unknown>
    const valid = validMatches(matches, paths)
    if (!valid) return undefined
    latest = replyGeneration as string
    return valid
  }

  return {
    async readScopes(signal) {
      const reply = await request({ kind: 'scopes' }, signal)
      if (reply === 'incompatible' || reply === undefined) return reply
      const { generation, scopes } = reply as { generation: string; scopes: unknown }
      if (!validScopes(scopes)) return undefined
      latest = generation
      return { generation, scopes: [...scopes] }
    },
    evaluateFiles,
    canReadFiles: (paths, generation, signal) =>
      evaluateFiles({
        action: 'read',
        paths,
        ...(generation !== undefined && { generation }),
        ...(signal && { signal }),
      }),
    canWriteFiles: (paths, generation, signal) =>
      evaluateFiles({
        action: 'write',
        paths,
        ...(generation !== undefined && { generation }),
        ...(signal && { signal }),
      }),
    generation: () => latest,
    subscribe(callback) {
      return (
        bus?.on(FILES_CHANGED, (data) => {
          if (
            isRecord(data) &&
            data.cwd === normalized &&
            (typeof data.generation === 'string' || data.generation === null)
          ) {
            latest = data.generation ?? undefined
            callback()
          }
        }) ?? (() => {})
      )
    },
  }
}
