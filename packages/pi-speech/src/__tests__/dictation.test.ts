import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import { describe, expect, it, vi } from 'vitest'

import { Recording, type RecordingDeps, registerDictation } from '../dictation.js'
import { Listening } from '../listening.js'
import type { Complete } from '../model.js'
import type { LiveTranscription } from '../stt.js'
import { emptyVocabulary, type VocabularyStatus } from '../vocab.js'

function fake() {
  const live: LiveTranscription = {
    write: vi.fn(),
    end: vi.fn(async () => 'raw words'),
    cancel: vi.fn(),
    onPartial: () => {},
    onError: () => {},
  }
  const mic = { stop: vi.fn() }
  const deps: RecordingDeps = {
    vocabulary: async () => emptyVocabulary(),
    prepare: async () => '/bin/helper',
    listen: () => new Listening(live),
    mic: () => mic,
    complete: () => undefined,
    configured: false,
    onUpdate: vi.fn(),
    done: vi.fn(),
  }
  return { live, mic, deps }
}
describe('native dictation state', () => {
  it('first finish resolves raw for the editor, stops mic and never submits', async () => {
    const { deps, mic, live } = fake()
    const recording = new Recording('existing', deps)
    await recording.start()
    expect(recording.state).toBe('listening')
    live.onPartial('raw')
    expect(recording.partial).toBe('raw')
    await recording.finish()
    expect(deps.done).toHaveBeenCalledOnce()
    expect(deps.done).toHaveBeenCalledWith({
      before: 'existing',
      raw: 'raw words',
      text: 'existing raw words',
      cleaned: false,
      unavailable: false,
    })
    expect(mic.stop).toHaveBeenCalledOnce()
    await recording.finish()
    expect(deps.done).toHaveBeenCalledOnce()
  })
  it('Escape during preparation never opens mic, cancellation settles once', async () => {
    const { deps } = fake()
    let release!: (bin: string) => void
    deps.prepare = () =>
      new Promise((resolve) => {
        release = resolve
      })
    deps.mic = vi.fn(deps.mic)
    const recording = new Recording('', deps)
    const started = recording.start()
    await Promise.resolve()
    recording.cancel()
    release('/bin/helper')
    await started
    expect(deps.mic).not.toHaveBeenCalled()
    expect(deps.done).toHaveBeenCalledOnce()
    expect(deps.done).toHaveBeenCalledWith(undefined, undefined)
  })
  it('Enter while starting is ignored and listening begins; Esc cancels while listening and finishing', async () => {
    const { deps, mic, live } = fake()
    let release!: (bin: string) => void
    deps.prepare = () =>
      new Promise((resolve) => {
        release = resolve
      })
    const recording = new Recording('', deps)
    const started = recording.start()
    await vi.waitFor(() => expect(release).toBeDefined())
    await recording.finish()
    expect(recording.state).toBe('preparing')
    expect(deps.done).not.toHaveBeenCalled()
    release('/bin/helper')
    await started
    expect(recording.state).toBe('listening')
    recording.cancel()
    expect(deps.done).toHaveBeenCalledWith(undefined, undefined)
    expect(mic.stop).toHaveBeenCalled()
    expect(live.cancel).toHaveBeenCalled()

    const second = fake()
    second.live.end = () => new Promise(() => {})
    const finishing = new Recording('', second.deps)
    await finishing.start()
    void finishing.finish()
    expect(finishing.state).toBe('finishing')
    finishing.cancel()
    expect(second.deps.done).toHaveBeenCalledWith(undefined, undefined)
    expect(second.live.cancel).toHaveBeenCalled()
  })
  it('configured model failure and registry exception fall back to raw', async () => {
    const { deps } = fake()
    deps.configured = true
    deps.complete = () => {
      throw new Error('unavailable')
    }
    const recording = new Recording('', deps)
    await recording.start()
    await recording.finish()
    expect(deps.done).toHaveBeenCalledWith(
      expect.objectContaining({ raw: 'raw words', text: 'raw words', unavailable: true }),
    )
  })
  it('native failure cancels without using a partial transcript', async () => {
    const { deps, live } = fake()
    const recording = new Recording('prior', deps)
    await recording.start()
    live.onPartial('partial')
    live.onError('native failure')
    expect(deps.done).toHaveBeenCalledWith(undefined, 'native failure')
  })
  it('registers only dictation command/keyboard shortcut; skips headless and busy sessions', async () => {
    const events = new Map<string, (e: unknown, c: ExtensionContext) => unknown>()
    const registerTool = vi.fn()
    let toggle: ((ctx: ExtensionContext) => Promise<void>) | undefined
    const pi = {
      on: (name: string, fn: (e: unknown, c: ExtensionContext) => unknown) => events.set(name, fn),
      registerTool,
      registerShortcut: (_key: string, opts: { handler: (ctx: ExtensionContext) => Promise<void> }) => {
        toggle = opts.handler
      },
      registerCommand: vi.fn(),
      setActiveTools: vi.fn(),
    } as unknown as ExtensionAPI
    const cache = vi.fn(() => ({
      warm: async () => emptyVocabulary(),
      get: async () => emptyVocabulary(),
      status: () => 'none' as const,
      dispose: vi.fn(),
    }))
    const custom = vi.fn()
    const ctx = {
      mode: 'rpc',
      hasUI: false,
      isIdle: () => true,
      hasPendingMessages: () => false,
      ui: { notify: vi.fn(), custom },
    } as unknown as ExtensionContext
    registerDictation(pi, { cache, supported: () => true })
    events.get('session_start')?.({}, ctx)
    await toggle?.(ctx)
    expect(cache).not.toHaveBeenCalled()
    expect(custom).not.toHaveBeenCalled()
    const busy = { ...ctx, mode: 'tui', hasUI: true, isIdle: () => false } as ExtensionContext
    await toggle?.(busy)
    expect(custom).not.toHaveBeenCalled()
    expect(registerTool).not.toHaveBeenCalled()
  })
})

type Modal = { render(width: number): string[]; handleInput(data: string): void; dispose(): void }
// Tags colours so tests can assert which theme colour wraps which text.
const theme = { fg: (colour: string, text: string) => `<${colour}>${text}</${colour}>` }

function modalHarness(
  deps: RecordingDeps,
  startMic = vi.fn(deps.mic),
  initialEditor = 'prior draft',
  overrides: Parameters<typeof registerDictation>[1] = {},
) {
  const events = new Map<string, (e: unknown, c: ExtensionContext) => unknown>()
  let toggle!: (ctx: ExtensionContext) => Promise<void>
  let command!: (args: string, ctx: ExtensionContext) => Promise<void>
  const harness = { modal: undefined as unknown as Modal, vocabulary: 'scanning' as VocabularyStatus }
  const pi = {
    on: (name: string, fn: (e: unknown, c: ExtensionContext) => unknown) => events.set(name, fn),
    registerShortcut: (_key: string, opts: { handler: (ctx: ExtensionContext) => Promise<void> }) => {
      toggle = opts.handler
    },
    registerCommand: (_name: string, opts: { handler: typeof command }) => {
      command = opts.handler
    },
    sendUserMessage: vi.fn(),
    getFlag: () => false,
  } as unknown as ExtensionAPI
  let editor = initialEditor
  const ctx = {
    mode: 'tui',
    hasUI: true,
    cwd: '/work',
    isIdle: () => true,
    hasPendingMessages: () => false,
    ui: {
      getEditorText: () => editor,
      setEditorText: (value: string) => {
        editor = value
      },
      setStatus: vi.fn(),
      notify: vi.fn(),
      custom: (factory: (tui: unknown, theme: unknown, keys: unknown, done: (value: unknown) => void) => Modal) =>
        new Promise((resolve) => {
          harness.modal = factory({ requestRender: vi.fn() }, theme, undefined, (value) => resolve(value))
        }),
    },
  } as unknown as ExtensionContext
  registerDictation(pi, {
    supported: () => true,
    cache: () => ({
      warm: async () => emptyVocabulary(),
      get: async () => emptyVocabulary(),
      status: () => harness.vocabulary,
      dispose: vi.fn(),
    }),
    config: () => ({ config: {}, warnings: [] }),
    prepare: (_config, signal) => deps.prepare(signal),
    listen: (bin) => deps.listen(bin),
    mic: (_config, onData, onError) => startMic(onData, onError),
    complete: () => undefined,
    ...overrides,
  })
  events.get('session_start')?.({}, ctx)
  return {
    harness,
    events,
    ctx,
    pi,
    startMic,
    toggle: () => toggle(ctx),
    dictate: (args: string) => command(args, ctx),
    editor: () => editor,
  }
}

it('loads settings once per session, warns once, and reloads on the next session', async () => {
  const { deps } = fake()
  const config = vi.fn(() => ({ config: {}, warnings: ['`speech.model` invalid; cleanup disabled.'] }))
  const { harness, events, ctx, startMic, toggle, dictate } = modalHarness(deps, undefined, 'prior draft', { config })
  expect(config).toHaveBeenCalledTimes(1)
  for (let i = 1; i <= 2; i++) {
    const run = toggle()
    await vi.waitFor(() => expect(startMic).toHaveBeenCalledTimes(i))
    harness.modal.handleInput('\x1b')
    await run
  }
  await dictate('status')
  expect(config).toHaveBeenCalledTimes(1)
  const warned = () =>
    vi.mocked(ctx.ui.notify).mock.calls.filter(([message]) => message === '`speech.model` invalid; cleanup disabled.')
  expect(warned()).toHaveLength(1)
  events.get('session_shutdown')?.({}, ctx)
  events.get('session_start')?.({}, ctx)
  expect(config).toHaveBeenCalledTimes(2)
  expect(warned()).toHaveLength(2)
})

it('focused keyboard modal finishes into the editor and Escape restores the prior draft', async () => {
  const { deps } = fake()
  const { harness, events, ctx, pi, startMic, toggle, editor } = modalHarness(deps)
  const first = toggle()
  await vi.waitFor(() => expect(startMic).toHaveBeenCalledOnce())
  await Promise.resolve()
  harness.modal.handleInput('\r')
  await first
  expect(editor()).toBe('prior draft raw words')
  expect(pi.sendUserMessage).not.toHaveBeenCalled()
  const second = toggle()
  harness.modal.handleInput('\x1b')
  await second
  expect(editor()).toBe('prior draft raw words')
  expect(pi.sendUserMessage).not.toHaveBeenCalled()
  events.get('session_shutdown')?.({}, ctx)
  expect(ctx.ui.setStatus).not.toHaveBeenCalled()
})

it('state line shows the coloured indicator, muted word and muted help hint', async () => {
  const { deps, live } = fake()
  let release!: (bin: string) => void
  deps.prepare = () =>
    new Promise((resolve) => {
      release = resolve
    })
  let end!: (raw: string) => void
  live.end = () =>
    new Promise((resolve) => {
      end = resolve
    })
  const { harness, ctx, startMic, toggle } = modalHarness(deps)
  const run = toggle()
  await vi.waitFor(() => expect(harness.modal).toBeDefined())
  const top = () => harness.modal.render(120)[0]
  expect(top()).toMatch(/^<warning>●<\/warning> <muted>Starting<\/muted> +<muted>\? help<\/muted>$/)
  release('/bin/helper')
  await vi.waitFor(() => expect(startMic).toHaveBeenCalledOnce())
  expect(top()).toMatch(/^<error>●<\/error> <muted>Listening<\/muted> +<muted>\? help<\/muted>$/)
  harness.modal.handleInput('\r')
  expect(top()).toMatch(/^<warning>●<\/warning> <muted>Finishing<\/muted> +<muted>\? help<\/muted>$/)
  expect(harness.modal.render(50)[0]).not.toContain('help')
  end('words')
  await run
  expect(ctx.ui.setStatus).not.toHaveBeenCalled()
})

it('? toggles the help panel, which resets per recording and leaves Enter/Esc working', async () => {
  const { deps } = fake()
  const { harness, startMic, toggle, editor } = modalHarness(deps)
  const helpShown = () => harness.modal.render(120).some((line) => line.includes('Locale: system'))
  const first = toggle()
  await vi.waitFor(() => expect(startMic).toHaveBeenCalledOnce())
  expect(helpShown()).toBe(false)
  harness.modal.handleInput('?')
  expect(helpShown()).toBe(true)
  expect(harness.modal.render(120)[0]).not.toContain('? help')
  expect(harness.modal.render(120).join('\n')).toContain('cleanup: disabled')
  expect(harness.modal.render(120).join('\n')).toContain('thinking: off · prompt: default')
  // Help reads the live cache status, so it moves from scanning to ready while open.
  expect(harness.modal.render(120).join('\n')).toContain('vocabulary: scanning')
  harness.vocabulary = 'ready'
  expect(harness.modal.render(120).join('\n')).toContain('vocabulary: ready')
  harness.modal.handleInput('?')
  expect(helpShown()).toBe(false)
  // Kitty keyboard protocol encodes Shift+/ as CSI-u.
  harness.modal.handleInput('\x1b[47:63;2u')
  expect(helpShown()).toBe(true)
  harness.modal.handleInput('\r')
  await first
  expect(editor()).toBe('prior draft raw words')
  const second = toggle()
  await vi.waitFor(() => expect(startMic).toHaveBeenCalledTimes(2))
  expect(helpShown()).toBe(false)
  harness.modal.handleInput('?')
  harness.modal.handleInput('\x1b')
  await second
  expect(editor()).toBe('prior draft raw words')
})

it('prepares the speech helper once per session and does not save a failed check', async () => {
  const { deps } = fake()
  const prepare = vi.fn<RecordingDeps['prepare']>().mockRejectedValueOnce(new Error('check failed'))
  prepare.mockResolvedValue('/bin/helper')
  deps.prepare = prepare
  const { harness, events, ctx, startMic, toggle } = modalHarness(deps)
  // A failed check cancels the recording and is not saved.
  await toggle()
  expect(prepare).toHaveBeenCalledTimes(1)
  for (let i = 1; i <= 2; i++) {
    const run = toggle()
    await vi.waitFor(() => expect(startMic).toHaveBeenCalledTimes(i))
    harness.modal.handleInput('\x1b')
    await run
  }
  expect(prepare).toHaveBeenCalledTimes(2)
  // Shutdown clears the saved helper.
  events.get('session_shutdown')?.({}, ctx)
  events.get('session_start')?.({}, ctx)
  const run = toggle()
  await vi.waitFor(() => expect(startMic).toHaveBeenCalledTimes(3))
  harness.modal.handleInput('\x1b')
  await run
  expect(prepare).toHaveBeenCalledTimes(3)
})

it('shows the cleaned editor text dimmed (last 3 lines) above a 12-line transcript', async () => {
  const { deps, live } = fake()
  const before = 'one\ntwo\nthree\nfo\x07ur\x1b[31m\nfive'
  const { harness, startMic, toggle } = modalHarness(deps, undefined, before)
  const run = toggle()
  await vi.waitFor(() => expect(startMic).toHaveBeenCalledOnce())
  live.onPartial(Array.from({ length: 20 }, (_, i) => `line${i}`).join('\n'))
  const lines = harness.modal.render(120)
  expect(lines.slice(1, 4)).toEqual(['<dim>three</dim>', '<dim>four</dim>', '<dim>five</dim>'])
  expect(lines.slice(4)).toHaveLength(12)
  expect(lines.at(-1)).toBe('line19')
  harness.modal.handleInput('\x1b')
  await run
  const empty = modalHarness(fake().deps, undefined, '  ')
  const next = empty.toggle()
  await vi.waitFor(() => expect(empty.harness.modal).toBeDefined())
  expect(empty.harness.modal.render(120).slice(1)).toEqual(['Speak naturally.'])
  empty.harness.modal.handleInput('\x1b')
  await next
})

it('/dictate raw, undo and status use the last recording and live state', async () => {
  const { deps } = fake()
  const complete = vi.fn<Complete>(async () => JSON.stringify({ text: 'cleaned text' }))
  const { harness, ctx, startMic, toggle, dictate, editor } = modalHarness(deps, undefined, 'prior draft', {
    config: () => ({
      config: { model: 'p/m', locale: 'en-US', thinking: 'low', cleanupPrompt: 'Secret instructions.' },
      warnings: [],
    }),
    complete: () => complete,
  })
  await dictate('raw')
  expect(ctx.ui.notify).toHaveBeenLastCalledWith('No recent dictation.', 'info')
  const run = toggle()
  await vi.waitFor(() => expect(startMic).toHaveBeenCalledOnce())
  harness.modal.handleInput('\r')
  await run
  expect(editor()).toBe('cleaned text')
  await dictate('raw')
  expect(editor()).toBe('prior draft raw words')
  await dictate('undo')
  expect(editor()).toBe('prior draft')
  harness.vocabulary = 'ready'
  await dictate('status')
  expect(ctx.ui.notify).toHaveBeenLastCalledWith(
    'Native Apple speech · Locale: en-US · vocabulary: ready · cleanup: configured and available · thinking: low · prompt: custom',
  )
  expect(vi.mocked(ctx.ui.notify).mock.calls.flat().join('\n')).not.toContain('Secret instructions')
})

it.each(['session_shutdown', 'agent_start'])('%s during a recording releases the mic and helper', async (event) => {
  const { deps, mic, live } = fake()
  const { harness, events, ctx, startMic, toggle } = modalHarness(deps)
  const run = toggle()
  await vi.waitFor(() => expect(startMic).toHaveBeenCalledOnce())
  events.get(event)?.({}, ctx)
  await run
  expect(mic.stop).toHaveBeenCalled()
  expect(live.cancel).toHaveBeenCalled()
  // The modal is closed; a later key does nothing.
  harness.modal.handleInput('\r')
  expect(live.end).not.toHaveBeenCalled()
})

it('Esc during cleanup aborts the model request and restores the old editor text', async () => {
  const { deps } = fake()
  let signal!: AbortSignal
  const complete = vi.fn<Complete>(
    (_system, _user, s) =>
      new Promise(() => {
        signal = s
      }),
  )
  const { harness, startMic, toggle, editor } = modalHarness(deps, undefined, 'prior draft', {
    config: () => ({ config: { model: 'p/m' }, warnings: [] }),
    complete: () => complete,
  })
  const run = toggle()
  await vi.waitFor(() => expect(startMic).toHaveBeenCalledOnce())
  harness.modal.handleInput('\r')
  await vi.waitFor(() => expect(complete).toHaveBeenCalledOnce())
  harness.modal.handleInput('\x1b')
  await run
  expect(signal.aborted).toBe(true)
  expect(editor()).toBe('prior draft')
})
