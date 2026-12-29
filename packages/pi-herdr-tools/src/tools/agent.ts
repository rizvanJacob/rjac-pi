/**
 * `hc_agent`: dispatch an agent definition as a real Herdr sub-agent.
 *
 * The child is an interactive `pi` started with `hc run`, so herdr-core records the calling
 * terminal as its `parent`, shows it in the sidebar and reports its status. The task is typed
 * in with `hc send`, the parent waits on the reported status, then reads the answer off the
 * terminal screen behind a sentinel.
 */

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import type { ExtensionAPI, ExtensionToolContext } from '@earendil-works/pi-coding-agent'
import { withFileMutationQueue } from '@earendil-works/pi-coding-agent'

import type { AgentConfig, AgentScope, ToolJoin } from '../agents'
import { discoverAgents, joinTools } from '../agents'
import type { ThinkingLevel } from '../constants'
import {
  COLLAPSED_ITEM_COUNT,
  DELIVERY_ATTEMPTS,
  DISPATCH_TIMEOUT_MS,
  HC_AGENT,
  MAX_CONCURRENCY,
  MAX_PARALLEL_TASKS,
  NOT_STARTED_MARKER,
  READ_LINES,
  READY_POLL_MS,
  READY_TIMEOUT_MS,
  RESULT_END,
  RESULT_START,
  WAIT_POLL_MS,
} from '../constants'
import {
  errorResult,
  extractAddress,
  extractResult,
  extractTerminals,
  failureText,
  readString,
  runHc,
  sleep,
  stripAnsi,
  textResult,
  truncate,
  withEnv,
} from '../hc'
import { rememberSpawned } from '../ownership'
import { AgentParams } from '../schema'
import { lockdownMissingMessage, resolveChildProfile } from '../settings'

type Mode = 'single' | 'parallel' | 'chain'

interface DispatchResult {
  agent: string
  agentSource: 'user' | 'project' | 'unknown'
  task: string
  address: string | null
  status: string | null
  output: string
  error: string | undefined
}

interface ToolReport {
  request: string[]
  kept: string[]
  dropped: string[]
  unused: string[]
}

interface DispatchDetails {
  mode: Mode
  agentScope: AgentScope
  projectAgentsDir: string | null
  tools: ToolReport
  results: DispatchResult[]
}

interface DispatchOptions {
  pi: ExtensionAPI
  ctx: ExtensionToolContext
  agent: AgentConfig
  task: string
  cwd: string
  callId: string
  signal: AbortSignal | undefined
  model: string | undefined
  thinkingLevel: ThinkingLevel | undefined
  /** Env names forwarded from this process into the child; see `herdrTools.childEnv`. */
  envNames: string[]
}

async function writePromptToTempFile(agentName: string, prompt: string): Promise<{ dir: string; filePath: string }> {
  const tmpDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'pi-hc-agent-'))
  const safeName = agentName.replace(/[^\w.-]+/g, '_')
  const filePath = path.join(tmpDir, `prompt-${safeName}.md`)
  await withFileMutationQueue(filePath, async () => {
    await fs.promises.writeFile(filePath, prompt, { encoding: 'utf-8', mode: 0o600 })
  })
  return { dir: tmpDir, filePath }
}

/** The same `pi` invocation `subagent` uses, so the child is the same binary as the parent. */
function getPiInvocation(args: string[]): { command: string; args: string[] } {
  const currentScript = process.argv[1]
  const isBunVirtualScript = currentScript?.startsWith('/$bunfs/root/')
  if (currentScript && !isBunVirtualScript && fs.existsSync(currentScript)) {
    return { command: process.execPath, args: [currentScript, ...args] }
  }

  const execName = path.basename(process.execPath).toLowerCase()
  if (!/^(node|bun)(\.exe)?$/.test(execName)) {
    return { command: process.execPath, args }
  }

  return { command: 'pi', args }
}

function resultInstructions(): string {
  return [
    'Finish by printing your final answer between these markers, on their own lines:',
    RESULT_START,
    '<your answer>',
    RESULT_END,
    'If you need an answer from a person before you can finish, say so plainly in your last line.',
  ].join('\n')
}

async function mapWithConcurrencyLimit<TIn, TOut>(
  items: TIn[],
  concurrency: number,
  fn: (item: TIn, index: number) => Promise<TOut>,
): Promise<TOut[]> {
  if (items.length === 0) return []
  const limit = Math.max(1, Math.min(concurrency, items.length))
  const results: TOut[] = new Array<TOut>(items.length)
  let nextIndex = 0
  const workers = new Array(limit).fill(null).map(async () => {
    while (true) {
      const current = nextIndex++
      if (current >= items.length) return
      const item = items[current]
      if (item !== undefined) results[current] = await fn(item, current)
    }
  })
  await Promise.all(workers)
  return results
}

async function readScreen(
  pi: ExtensionAPI,
  ctx: ExtensionToolContext,
  address: string,
  lines: number,
  signal: AbortSignal | undefined,
): Promise<string> {
  const result = await runHc(pi, ['read', address, '--lines', String(lines)], { cwd: ctx.cwd, signal })
  return result.code === 0 ? stripAnsi(result.stdout).trim() : ''
}

interface TerminalState {
  found: boolean
  status: string | undefined
  error: string | undefined
}

async function terminalState(
  pi: ExtensionAPI,
  ctx: ExtensionToolContext,
  address: string,
  signal: AbortSignal | undefined,
): Promise<TerminalState> {
  const result = await runHc(pi, ['ls', '--json'], { cwd: ctx.cwd, signal })
  if (result.code !== 0) return { found: false, status: undefined, error: failureText(result, 'hc ls failed') }

  const record = extractTerminals(result.stdout).find((item) => readString(item, 'address') === address)
  if (!record) return { found: false, status: undefined, error: undefined }
  return { found: true, status: readString(record, 'status'), error: undefined }
}

async function waitForSettle(
  pi: ExtensionAPI,
  ctx: ExtensionToolContext,
  address: string,
  signal: AbortSignal | undefined,
): Promise<{ status: string | undefined; error: string | undefined }> {
  const deadline = Date.now() + DISPATCH_TIMEOUT_MS
  while (true) {
    const state = await terminalState(pi, ctx, address, signal)
    if (state.error !== undefined) return { status: undefined, error: state.error }
    if (!state.found) {
      return { status: undefined, error: `Terminal ${address} is gone before reporting a result.` }
    }
    if (state.status !== undefined && state.status !== 'working') {
      return { status: state.status, error: undefined }
    }
    if (Date.now() >= deadline) {
      return { status: state.status, error: `Timed out after ${DISPATCH_TIMEOUT_MS} ms waiting for ${address}.` }
    }
    await sleep(WAIT_POLL_MS, signal)
  }
}

/**
 * Readiness: a fresh child does not report a status until its `pi` is up. Polling for any
 * status is what `hc wait` would gate on, without its "plain program waits for exit" case.
 */
async function waitForReady(
  pi: ExtensionAPI,
  ctx: ExtensionToolContext,
  address: string,
  signal: AbortSignal | undefined,
): Promise<boolean> {
  const deadline = Date.now() + READY_TIMEOUT_MS
  while (Date.now() < deadline) {
    const state = await terminalState(pi, ctx, address, signal)
    if (state.error !== undefined) return false
    if (!state.found) return false
    if (state.status !== undefined) return true
    await sleep(READY_POLL_MS, signal)
  }
  return false
}

/**
 * Wait for readiness, then `hc send --wait`, which reports `not_started` instead of dropping the
 * message into a booting TUI. On `not_started`, read before resending: the manual warns that a
 * failed send may still have arrived, and a blind resend would run the task twice.
 */
async function deliverTask(
  pi: ExtensionAPI,
  ctx: ExtensionToolContext,
  address: string,
  task: string,
  signal: AbortSignal | undefined,
): Promise<string | undefined> {
  for (let attempt = 1; attempt <= DELIVERY_ATTEMPTS; attempt++) {
    if (!(await waitForReady(pi, ctx, address, signal))) {
      return `${address} did not report ready within ${READY_TIMEOUT_MS} ms.`
    }

    const sent = await runHc(pi, ['send', '--wait', address, `Task: ${task}`], { cwd: ctx.cwd, signal })
    if (sent.code !== 0) return failureText(sent, `Could not deliver the task to ${address}`)
    if (!stripAnsi(sent.stdout).includes(NOT_STARTED_MARKER)) return undefined

    const screen = await readScreen(pi, ctx, address, READ_LINES, signal)
    if (screen.includes(task)) return undefined
    if (attempt === DELIVERY_ATTEMPTS) {
      return `${address} did not start the task after ${DELIVERY_ATTEMPTS} attempts.`
    }
  }
  return undefined
}

async function runDispatch(options: DispatchOptions): Promise<DispatchResult> {
  const { pi, ctx, agent, task, cwd, callId, signal, model, thinkingLevel, envNames } = options
  const result: DispatchResult = {
    agent: agent.name,
    agentSource: agent.source,
    task,
    address: null,
    status: null,
    output: '',
    error: undefined,
  }

  let promptDir: string | null = null
  let promptPath: string | null = null
  try {
    const args: string[] = []
    if (model !== undefined) args.push('--model', model)
    if (thinkingLevel !== undefined) args.push('--thinking', thinkingLevel)
    if (agent.tools && agent.tools.length > 0) args.push('--tools', agent.tools.join(','))
    // Never rely on the environment reaching the child through `hc run`.
    args.push('--lockdown-subagent')

    const temp = await writePromptToTempFile(agent.name, `${agent.systemPrompt.trim()}\n\n${resultInstructions()}`)
    promptDir = temp.dir
    promptPath = temp.filePath
    args.push('--append-system-prompt', promptPath)

    const invocation = getPiInvocation(args)
    // `--bg`: without it `hc run` streams the child's screen here and blocks for 180 s.
    // `--no-notify`: this tool waits for the child itself, so its exit note would only be noise.
    const runArgs = [
      'run',
      '--bg',
      '--json',
      '--no-notify',
      '--cwd',
      cwd,
      '--label',
      `${HC_AGENT}=${callId}`,
      '--',
      ...withEnv(invocation.command, invocation.args, envNames),
    ]
    const started = await runHc(pi, runArgs, { cwd: ctx.cwd, signal })
    if (started.code !== 0) {
      result.error = failureText(started, 'hc run failed')
      return result
    }

    const address = extractAddress(started.stdout)
    if (!address) {
      result.error = `hc run did not report a terminal address: ${truncate(started.stdout.trim() || started.stderr.trim(), 2000)}`
      return result
    }
    result.address = address
    rememberSpawned(address)

    const deliveryError = await deliverTask(pi, ctx, address, task, signal)
    if (deliveryError !== undefined) {
      result.error = deliveryError
      // The child's screen is where the reason lives (a missing API key, a TLS error, a dialog).
      result.output = await readScreen(pi, ctx, address, READ_LINES, signal)
      return result
    }

    const settled = await waitForSettle(pi, ctx, address, signal)
    result.status = settled.status ?? null
    if (settled.error !== undefined) {
      result.error = settled.error
    } else if (settled.status === 'error') {
      result.error = 'The child reported an error; its screen is below.'
    }

    const body = extractResult(await readScreen(pi, ctx, address, READ_LINES, signal))
    result.output =
      settled.status === 'blocked'
        ? `${address} needs input. Answer it with hc_manage_subagent (action "send").\n\n${body}`
        : body
    return result
  } finally {
    if (promptPath)
      try {
        fs.unlinkSync(promptPath)
      } catch {
        /* ignore */
      }
    if (promptDir)
      try {
        fs.rmdirSync(promptDir)
      } catch {
        /* ignore */
      }
  }
}

function mergeJoins(joins: ToolJoin[]): ToolReport {
  const request = new Set<string>()
  const kept = new Set<string>()
  const dropped = new Set<string>()
  const unused = new Set<string>()

  for (const join of joins) {
    for (const tool of [...join.kept, ...join.dropped]) request.add(tool)
    for (const tool of join.kept) kept.add(tool)
    for (const tool of join.dropped) dropped.add(tool)
    for (const tool of join.unused) unused.add(tool)
  }
  return { request: [...request], kept: [...kept], dropped: [...dropped], unused: [...unused] }
}

function toolNotes(tools: ToolReport): string {
  const notes: string[] = []
  if (tools.dropped.length > 0) {
    notes.push(`Tools requested but dropped by the child's lockdown profile: ${tools.dropped.join(', ')}`)
  }
  if (tools.unused.length > 0) {
    notes.push(`Profile tools the definition did not request: ${tools.unused.join(', ')}`)
  }
  return notes.join('\n')
}

function renderResults(mode: Mode, results: DispatchResult[]): string {
  const summary = results.map((result, index) => {
    const where = result.address ? ` @${result.address}` : ''
    return `${index + 1}. ${result.agent}${where} — ${result.error !== undefined ? 'failed' : (result.status ?? 'unknown')}`
  })
  const shown = summary.slice(0, COLLAPSED_ITEM_COUNT)
  if (summary.length > shown.length) shown.push(`... ${summary.length - shown.length} more`)

  const sections = results.map((result, index) => {
    const where = result.address ? ` @${result.address}` : ''
    const head = `${index + 1}. ${result.agent}${where} — ${result.error !== undefined ? 'failed' : (result.status ?? 'unknown')}`
    const body =
      result.error !== undefined ? `error: ${result.error}\n${result.output}` : result.output || '(no output)'
    return `${head}\n${body}`
  })

  return [`${mode} results (${results.length}):`, ...shown, '', ...sections].join('\n')
}

export function registerAgentTool(pi: ExtensionAPI, getChildEnv: () => string[]): void {
  pi.registerTool({
    name: HC_AGENT,
    label: 'HC Agent',
    description:
      'Dispatch an agent definition as a visible Herdr sub-agent: `hc run` starts an interactive `pi` under the calling ' +
      'terminal, `hc send` types in the task, and the answer comes back once the agent settles. Same agent definitions and ' +
      'single/parallel/chain modes as `subagent`, but the child appears in Herdr and can be steered.',
    parameters: AgentParams,
    async execute(toolCallId, params, signal, _onUpdate, ctx) {
      const hasChain = Array.isArray(params.chain) && params.chain.length > 0
      const hasTasks = Array.isArray(params.tasks) && params.tasks.length > 0
      const hasSingle = typeof params.agent === 'string' && typeof params.task === 'string'
      const agentScope: AgentScope = params.agentScope ?? 'project'
      const mode: Mode = hasChain ? 'chain' : hasTasks ? 'parallel' : 'single'

      const discovery = discoverAgents(ctx.cwd, agentScope)
      const agents = discovery.agents
      const makeDetails = (results: DispatchResult[], tools: ToolReport): DispatchDetails => ({
        mode,
        agentScope,
        projectAgentsDir: discovery.projectAgentsDir,
        tools,
        results,
      })

      if ([hasChain, hasTasks, hasSingle].filter(Boolean).length !== 1) {
        return errorResult(
          'Provide exactly one of: agent+task (single), tasks (parallel), or chain.',
          makeDetails([], mergeJoins([])),
        )
      }

      if (
        (agentScope === 'project' || agentScope === 'both') &&
        (params.confirmProjectAgents ?? true) &&
        ctx.hasUI &&
        !ctx.isProjectTrusted()
      ) {
        const requested = new Set<string>()
        if (params.agent !== undefined) requested.add(params.agent)
        for (const item of params.tasks ?? []) requested.add(item.agent)
        for (const step of params.chain ?? []) requested.add(step.agent)

        const project = Array.from(requested)
          .map((name) => agents.find((candidate) => candidate.name === name))
          .filter((candidate): candidate is AgentConfig => candidate?.source === 'project')

        if (project.length > 0) {
          const ok = await ctx.ui.confirm(
            'Run project-local agents?',
            `Agents: ${project.map((candidate) => candidate.name).join(', ')}\nSource: ${discovery.projectAgentsDir ?? '(unknown)'}\n\nProject agents are repo-controlled. Only continue for trusted repositories.`,
          )
          if (!ok) {
            return textResult('Canceled: project-local agents not approved.', makeDetails([], mergeJoins([])))
          }
        }
      }

      const dispatchCwd = params.cwd ?? ctx.cwd
      const profile = resolveChildProfile(dispatchCwd)
      if (!profile.lockdownLoaded) {
        return errorResult(lockdownMissingMessage(dispatchCwd), makeDetails([], mergeJoins([])))
      }

      const parentModel = ctx.model ? `${ctx.model.provider}/${ctx.model.id}` : undefined
      const envNames = getChildEnv()
      const unknownAgent = (name: string): string =>
        `Unknown agent: "${name}". Available agents: ${agents.length > 0 ? agents.map((candidate) => candidate.name).join(', ') : 'none'}.`
      const runFor = (agent: AgentConfig, task: string, cwd: string): Promise<DispatchResult> =>
        runDispatch({
          pi,
          ctx,
          agent,
          task,
          cwd,
          callId: toolCallId,
          signal,
          model: agent.model ?? parentModel,
          thinkingLevel: params.thinkingLevel ?? agent.thinkingLevel,
          envNames,
        })

      if (hasSingle) {
        const agentName = params.agent
        const task = params.task
        if (agentName === undefined || task === undefined) {
          return errorResult(
            'Provide exactly one of: agent+task (single), tasks (parallel), or chain.',
            makeDetails([], mergeJoins([])),
          )
        }
        const agent = agents.find((candidate) => candidate.name === agentName)
        if (!agent) return errorResult(unknownAgent(agentName), makeDetails([], mergeJoins([])))

        const joins = [joinTools(agent.tools, profile.toolNames)]
        const tools = mergeJoins(joins)
        const result = await runFor(agent, task, dispatchCwd)
        const text = [
          toolNotes(tools),
          result.error !== undefined ? `Agent ${agent.name} failed: ${result.error}` : result.output,
        ]
          .filter(Boolean)
          .join('\n\n')
        const details = makeDetails([result], tools)
        return result.error !== undefined ? errorResult(text, details) : textResult(text, details)
      }

      if (hasTasks) {
        const tasks = params.tasks ?? []
        if (tasks.length > MAX_PARALLEL_TASKS) {
          return errorResult(
            `Too many parallel tasks (${tasks.length}). Maximum is ${MAX_PARALLEL_TASKS}.`,
            makeDetails([], mergeJoins([])),
          )
        }

        const joins: ToolJoin[] = []
        const results = await mapWithConcurrencyLimit(tasks, MAX_CONCURRENCY, async (item) => {
          const agent = agents.find((candidate) => candidate.name === item.agent)
          if (!agent) {
            return {
              agent: item.agent,
              agentSource: 'unknown' as const,
              task: item.task,
              address: null,
              status: null,
              output: '',
              error: unknownAgent(item.agent),
            }
          }
          joins.push(joinTools(agent.tools, profile.toolNames))
          return runFor(agent, item.task, item.cwd ?? dispatchCwd)
        })

        const tools = mergeJoins(joins)
        const text = [toolNotes(tools), renderResults('parallel', results)].filter(Boolean).join('\n\n')
        const details = makeDetails(results, tools)
        return results.some((result) => result.error !== undefined)
          ? errorResult(text, details)
          : textResult(text, details)
      }

      const steps = params.chain ?? []
      const joins: ToolJoin[] = []
      const results: DispatchResult[] = []
      let previous = ''
      for (const step of steps) {
        const agent = agents.find((candidate) => candidate.name === step.agent)
        if (!agent) {
          results.push({
            agent: step.agent,
            agentSource: 'unknown',
            task: step.task,
            address: null,
            status: null,
            output: '',
            error: unknownAgent(step.agent),
          })
          break
        }
        joins.push(joinTools(agent.tools, profile.toolNames))
        const result = await runFor(agent, step.task.replace(/\{previous\}/g, previous), step.cwd ?? dispatchCwd)
        results.push(result)
        if (result.error !== undefined) break
        previous = result.output
      }

      const tools = mergeJoins(joins)
      const text = [toolNotes(tools), renderResults('chain', results)].filter(Boolean).join('\n\n')
      const details = makeDetails(results, tools)
      return results.some((result) => result.error !== undefined)
        ? errorResult(text, details)
        : textResult(text, details)
    },
  })
}
