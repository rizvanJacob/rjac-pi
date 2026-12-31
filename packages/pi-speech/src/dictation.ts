/* eslint-disable no-control-regex -- Reject unsafe terminal and path control characters explicitly. */
import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'
import {
  decodeKittyPrintable,
  matchesKey,
  stripTerminalSequences,
  truncateToWidth,
  visibleWidth,
  wrapTextWithAnsi,
} from '@earendil-works/pi-tui'
import { createClient } from '@repo/lockdown-bus'

import { type LoadedConfig, loadSettings, type SpeechConfig, speechDir, type ThinkingSetting } from './config.js'
import type { DebugSource } from './debug.js'
import { cleanTranscript, combine } from './distill.js'
import { Listening } from './listening.js'
import { type Mic, MIC_RATE, startMic } from './mic.js'
import { type Complete, strictComplete } from './model.js'
import { prepareApple, startAppleStream } from './stt.js'
import { emptyVocabulary, type Vocabulary, VocabularyCache, type VocabularyStatus } from './vocab.js'

const STATE_LABEL = {
  preparing: ['Starting', 'warning'],
  listening: ['Listening', 'error'],
  finishing: ['Finishing', 'warning'],
  done: ['Finishing', 'warning'],
} as const
const CLEANUP_STATE = {
  disabled: 'disabled',
  unavailable: 'unavailable',
} as const
const HELP_HINT = '? help'
const KEY_HINTS = ['Enter or Alt+M: finish', 'Esc: cancel', '?: hide help']
const clean = (text: string) => stripTerminalSequences(text).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '')
const RECORD_LIMIT = 10 * 60_000
const FINISH_TIMEOUT = 30_000

export interface RecordingResult {
  before: string
  raw: string
  text: string
  cleaned: boolean
  unavailable: boolean
}

export interface RecordingDeps {
  vocabulary(): Promise<Vocabulary>
  prepare(signal: AbortSignal): Promise<string>
  listen(bin: string): Listening
  mic(onData: (pcm: Buffer) => void, onError: (message: string) => void): Mic
  complete(): Complete | undefined
  configured: boolean
  instructions?: string | undefined
  onUpdate(): void
  done(result: RecordingResult | undefined, error?: string): void
}

export type RecordState = 'preparing' | 'listening' | 'finishing' | 'done'

/** Recording state is independent of the TUI; no session submission or persistent output. */
export class Recording {
  state: RecordState = 'preparing'
  partial = ''
  private readonly controller = new AbortController()
  private listening: Listening | undefined
  private mic: Mic | undefined
  private vocabulary = emptyVocabulary()
  private timer: ReturnType<typeof setTimeout> | undefined
  private finishTimer: ReturnType<typeof setTimeout> | undefined

  constructor(
    private readonly before: string,
    private readonly deps: RecordingDeps,
  ) {}

  async start(): Promise<void> {
    try {
      // Snapshot once; cache refresh may continue for a later recording.
      this.vocabulary = await this.deps.vocabulary()
      if (this.controller.signal.aborted || this.state !== 'preparing') return
      const bin = await this.deps.prepare(this.controller.signal)
      if (this.controller.signal.aborted || this.state !== 'preparing') return
      this.listening = this.deps.listen(bin)
      this.listening.onText = (text) => {
        this.partial = text
        this.deps.onUpdate()
      }
      this.listening.onError = (message) => this.cancel(message)
      this.state = 'listening'
      const mic = this.deps.mic(
        (pcm) => this.listening?.write(pcm),
        (message) => this.cancel(message),
      )
      if (this.controller.signal.aborted) {
        mic.stop()
        return
      }
      this.mic = mic
      this.timer = setTimeout(() => {
        void this.finish()
      }, RECORD_LIMIT)
      this.deps.onUpdate()
    } catch (error) {
      if (!this.controller.signal.aborted)
        this.cancel(error instanceof Error ? error.message : 'Unable to start dictation.')
    }
  }

  async finish(): Promise<void> {
    // Ignored while starting; listening begins normally and a later Enter finishes.
    if (this.state !== 'listening' || !this.listening) return
    this.state = 'finishing'
    this.mic?.stop()
    this.mic = undefined
    clearTimeout(this.timer)
    this.finishTimer = setTimeout(() => this.cancel('Native recognition timed out.'), FINISH_TIMEOUT)
    this.deps.onUpdate()
    try {
      const raw = await this.listening.end()
      clearTimeout(this.finishTimer)
      if (this.controller.signal.aborted) return
      if (!raw.trim()) {
        this.cancel('No speech recognized. Check the microphone.')
        return
      }
      let complete: Complete | undefined
      try {
        complete = this.deps.complete()
      } catch {
        /* Unavailable registry: preserve raw dictation. */
      }
      const result = await cleanTranscript(
        raw,
        this.before,
        this.vocabulary,
        complete,
        this.controller.signal,
        this.deps.configured,
        undefined,
        this.deps.instructions,
      )
      if (this.controller.signal.aborted) return
      this.state = 'done'
      this.cleanup()
      this.deps.done({ before: this.before, raw, ...result })
    } catch {
      if (!this.controller.signal.aborted) this.cancel('Unable to finish native speech recognition.')
    }
  }

  cancel(error?: string): void {
    if (this.state === 'done') return
    this.state = 'done'
    this.controller.abort()
    this.cleanup()
    this.deps.done(undefined, error)
  }

  private cleanup() {
    clearTimeout(this.timer)
    clearTimeout(this.finishTimer)
    this.mic?.stop()
    this.mic = undefined
    this.listening?.cancel()
    this.listening = undefined
    this.vocabulary = emptyVocabulary()
  }
}

interface RuntimeDeps {
  cache(pi: ExtensionAPI, cwd: string): Pick<VocabularyCache, 'warm' | 'get' | 'status' | 'dispose'>
  config(ctx: ExtensionContext): LoadedConfig
  prepare(config: SpeechConfig, signal: AbortSignal): Promise<string>
  listen(bin: string, config: SpeechConfig): Listening
  mic(config: SpeechConfig, onData: (pcm: Buffer) => void, onError: (message: string) => void): Mic
  complete(ctx: ExtensionContext, configured?: string, thinking?: ThinkingSetting): Complete | undefined
  supported(): boolean
}

const defaultDeps: RuntimeDeps = {
  cache: (pi, cwd) => new VocabularyCache(cwd, createClient(pi.events, cwd)),
  config: (ctx) => loadSettings(ctx.cwd, ctx.isProjectTrusted()),
  prepare: (config, signal) => prepareApple(speechDir(), config.locale, signal),
  listen: (bin, config) => new Listening(startAppleStream(bin, MIC_RATE, config.locale)),
  mic: startMic,
  complete: strictComplete,
  supported: () => process.platform === 'darwin',
}

/** Modal with its own keyboard focus; never wraps UI methods or receives unrelated dialog keystrokes. */
export function registerDictation(pi: ExtensionAPI, overrides: Partial<RuntimeDeps> = {}): DebugSource {
  const deps = { ...defaultDeps, ...overrides }
  let cache: ReturnType<RuntimeDeps['cache']> | undefined
  let recording: Recording | undefined
  let last: RecordingResult | undefined
  let sessionEpoch = 0
  let opening = false
  // Read once per session; `/reload` restarts the session and reads them again.
  let settings: LoadedConfig = { config: {}, warnings: [] }
  // Helper path from the first successful compile + check, per locale; reused for the session.
  let prepared: { locale: string | undefined; bin: string } | undefined
  const interactive = (ctx: ExtensionContext) =>
    ctx.hasUI &&
    ctx.mode === 'tui' &&
    process.env.PI_LOCKDOWN_SUBAGENT !== '1' &&
    pi.getFlag?.('lockdown-subagent') !== true

  pi.on('session_start', (_event, ctx) => {
    sessionEpoch++
    last = undefined
    cache?.dispose()
    cache = undefined
    settings = { config: {}, warnings: [] }
    if (!interactive(ctx) || !deps.supported()) return
    settings = deps.config(ctx)
    for (const warning of settings.warnings) ctx.ui.notify(warning, 'warning')
    cache = deps.cache(pi, ctx.cwd)
    void cache.warm()
  })
  pi.on('session_shutdown', () => {
    sessionEpoch++
    recording?.cancel()
    recording = undefined
    opening = false
    cache?.dispose()
    cache = undefined
    last = undefined
    prepared = undefined
    settings = { config: {}, warnings: [] }
  })
  pi.on('agent_start', () => {
    recording?.cancel()
  })

  const cancelActive = () => recording?.cancel()
  const vocabularyStatus = (): VocabularyStatus => cache?.status() ?? 'none'
  const cleanupState = (ctx: ExtensionContext, config: SpeechConfig) => {
    if (!config.model) return CLEANUP_STATE.disabled
    try {
      // The model ID comes from settings; strip terminal sequences before rendering it.
      return deps.complete(ctx, config.model) ? clean(config.model) : CLEANUP_STATE.unavailable
    } catch {
      return CLEANUP_STATE.unavailable
    }
  }
  // Shared by the help panel and `/dictate status`. Never includes the prompt text.
  const statusLine = (config: SpeechConfig, cleanup: string) =>
    [
      `Locale: ${config.locale ?? 'system'}`,
      `vocabulary: ${vocabularyStatus() === 'incompatible' ? 'incompatible lockdown' : vocabularyStatus()}`,
      `cleanup: ${cleanup}`,
      `thinking: ${config.thinking ?? 'off'}`,
      `prompt: ${config.cleanupPrompt ? 'custom' : 'default'}`,
    ].join(' · ')

  const toggle = async (ctx: ExtensionContext) => {
    if (recording) {
      await recording.finish()
      return
    }
    if (opening) return
    if (!interactive(ctx) || !ctx.isIdle() || ctx.hasPendingMessages()) {
      ctx.ui.notify('Dictation requires an idle interactive Pi session.', 'warning')
      return
    }
    if (!deps.supported()) {
      ctx.ui.notify('Pi Speech requires macOS 26+.', 'warning')
      return
    }
    const before = ctx.ui.getEditorText()
    const { config } = settings
    const epoch = sessionEpoch
    opening = true
    let error: string | undefined
    try {
      const result = await ctx.ui.custom<RecordingResult | undefined>((tui, theme, _keys, done) => {
        const current = new Recording(before, {
          vocabulary: () => cache?.get() ?? Promise.resolve(emptyVocabulary()),
          prepare: async (signal) => {
            if (prepared && prepared.locale === config.locale) return prepared.bin
            const bin = await deps.prepare(config, signal)
            if (epoch === sessionEpoch) prepared = { locale: config.locale, bin }
            return bin
          },
          listen: (bin) => deps.listen(bin, config),
          mic: (onData, onError) => deps.mic(config, onData, onError),
          complete: () => deps.complete(ctx, config.model, config.thinking),
          configured: !!config.model,
          instructions: config.cleanupPrompt,
          onUpdate: () => tui.requestRender(),
          done: (value, message) => {
            error = message
            done(value)
          },
        })
        recording = current
        const cleanup = cleanupState(ctx, config)
        let showHelp = false
        const editorText = clean(before).trim()
        const modal = {
          render(width: number): string[] {
            const [word, colour] = STATE_LABEL[current.state]
            const state = `${theme.fg(colour, '●')} ${theme.fg('muted', word)}`
            const help = showHelp ? '' : theme.fg('muted', HELP_HINT)
            const gap = width - visibleWidth(state) - visibleWidth(help)
            const title = help && gap >= 1 ? state + ' '.repeat(gap) + help : truncateToWidth(state, width)
            const transcript = clean(current.partial)
            const helpPanel = showHelp
              ? [statusLine(config, cleanup), KEY_HINTS.join(' · ')].flatMap((line) =>
                  wrapTextWithAnsi(theme.fg('muted', line), width),
                )
              : []
            const editorLines = editorText
              ? wrapTextWithAnsi(editorText, width)
                  .slice(-3)
                  .map((line) => theme.fg('dim', line))
              : []
            return [
              title,
              ...helpPanel,
              ...editorLines,
              ...wrapTextWithAnsi(transcript || 'Speak naturally.', width).slice(-12),
            ]
          },
          invalidate() {},
          handleInput(data: string) {
            if (matchesKey(data, 'escape') || matchesKey(data, 'ctrl+c')) current.cancel()
            else if (matchesKey(data, 'enter') || matchesKey(data, 'alt+m') || data === 'µ') void current.finish()
            else if (data === '?' || decodeKittyPrintable(data) === '?') {
              showHelp = !showHelp
              tui.requestRender()
            }
          },
          dispose() {
            current.cancel()
          },
        }
        void current.start()
        return modal
      })
      if (epoch !== sessionEpoch) return
      if (result) {
        // The focused modal is gone; the ordinary editor owns the next Enter.
        ctx.ui.setEditorText(result.text)
        last = result
        ctx.ui.notify(
          result.cleaned
            ? 'Dictation cleaned. Review and press Enter to submit.'
            : result.unavailable
              ? 'Cleanup unavailable; raw dictation inserted for review.'
              : 'Dictation inserted for review.',
          'info',
        )
      } else {
        ctx.ui.setEditorText(before)
        ctx.ui.notify(error ?? 'Dictation cancelled.', error ? 'warning' : 'info')
      }
    } catch {
      if (epoch === sessionEpoch) {
        cancelActive()
        ctx.ui.setEditorText(before)
        ctx.ui.notify('Unable to open dictation.', 'warning')
      }
    } finally {
      if (epoch === sessionEpoch) {
        opening = false
        recording = undefined
      }
    }
  }
  pi.registerShortcut('alt+m', { description: 'Start/finish native dictation', handler: toggle })
  pi.registerCommand('dictate', {
    description: 'Native dictation; raw | undo | status',
    handler: async (args, ctx) => {
      if (!interactive(ctx)) return
      const command = args.trim()
      if (!command) {
        await toggle(ctx)
        return
      }
      if (command === 'status') {
        const { config } = settings
        ctx.ui.notify(`Native Apple speech · ${statusLine(config, cleanupState(ctx, config))}`)
        return
      }
      if (!ctx.isIdle() || recording) {
        ctx.ui.notify('Finish the current activity first.', 'warning')
        return
      }
      if (command === 'raw' || command === 'undo') {
        if (!last) {
          ctx.ui.notify('No recent dictation.', 'info')
          return
        }
        ctx.ui.setEditorText(command === 'raw' ? combine(last.before, last.raw) : last.before)
        return
      }
      ctx.ui.notify('Usage: /dictate [raw|undo|status]', 'info')
    },
  })
  return { vocabulary: () => cache?.warm(), status: vocabularyStatus, last: () => last }
}
