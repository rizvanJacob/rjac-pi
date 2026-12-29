// Native streaming Apple SpeechAnalyzer helper. No cloud recognition or audio files.
import { type ChildProcessWithoutNullStreams, execFile, spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'

const run = promisify(execFile)
const SWIFT_SOURCE = fileURLToPath(new URL('./apple-stt.swift', import.meta.url))

export interface LiveTranscription {
  write(pcm: Buffer): void
  end(): Promise<string>
  cancel(): void
  onPartial: (text: string) => void
  onError: (message: string) => void
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function argumentsFor(locale?: string, hints: string[] = []): string[] {
  return [...(locale ? ['--locale', locale] : []), ...(hints.length ? ['--words', hints.join('\n')] : [])]
}

/** Compiles the helper into the trusted agent directory and checks required locale assets. */
export async function prepareApple(stateDir: string, locale: string | undefined, signal: AbortSignal): Promise<string> {
  if (process.platform !== 'darwin') throw new Error('Pi Speech requires macOS 26 or later.')
  signal.throwIfAborted()
  const source = readFileSync(SWIFT_SOURCE)
  const hash = createHash('sha256').update(source).digest('hex').slice(0, 12)
  const dir = path.join(stateDir, 'bin')
  const bin = path.join(dir, `apple-stt-${hash}`)
  if (!existsSync(bin)) {
    mkdirSync(dir, { recursive: true, mode: 0o700 })
    const tmp = `${bin}.${process.pid}.tmp`
    try {
      await run('/usr/bin/xcrun', ['swiftc', '-parse-as-library', '-O', SWIFT_SOURCE, '-o', tmp], {
        timeout: 180_000,
        signal,
      })
      signal.throwIfAborted()
      renameSync(tmp, bin)
    } catch {
      signal.throwIfAborted()
      throw new Error(
        'Cannot build native speech helper. Install macOS 26+ and current Xcode command-line tools (xcode-select --install).',
      )
    } finally {
      rmSync(tmp, { force: true })
    }
  }
  try {
    await run(bin, ['check', ...argumentsFor(locale)], { timeout: 180_000, signal, maxBuffer: 65536 })
  } catch {
    signal.throwIfAborted()
    throw new Error(
      'Apple speech assets unavailable for the configured locale. Check macOS speech support and model download availability.',
    )
  }
  return bin
}

function stop(child: ChildProcessWithoutNullStreams) {
  if (child.exitCode !== null || child.signalCode !== null) return
  child.kill('SIGTERM')
  const timer = setTimeout(() => child.kill('SIGKILL'), 1000)
  timer.unref()
  child.once('close', () => clearTimeout(timer))
}

/** A single streaming request, with bounded pipe buffering and no fallback on helper failure. */
export function startAppleStream(
  bin: string,
  rate: number,
  locale: string | undefined,
  hints: string[],
): LiveTranscription {
  const child = spawn(bin, ['stream', '--rate', String(rate), ...argumentsFor(locale, hints.slice(0, 100))], {
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let finals = ''
  let ended = false
  let closed = false
  let complete = false
  let resolveDone!: (text: string) => void
  let rejectDone!: (error: Error) => void
  const done = new Promise<string>((resolve, reject) => {
    resolveDone = resolve
    rejectDone = reject
  })
  void done.catch(() => {})
  child.stderr.resume() // Never retain native logs or echo potentially sensitive text.
  const lines = createInterface({ input: child.stdout })

  function fail(message: string) {
    if (closed || complete) return
    closed = true
    lines.close()
    stop(child)
    rejectDone(new Error(message))
    live.onError(message)
  }

  const live: LiveTranscription = {
    onPartial: () => {},
    onError: () => {},
    write(pcm) {
      if (closed || complete || ended) return
      if (child.stdin.writableLength + pcm.length > 4 * 1024 * 1024) {
        fail('Speech recognizer cannot keep up with the microphone.')
        return
      }
      try {
        child.stdin.write(pcm)
      } catch {
        fail('Speech recognizer input stopped.')
      }
    },
    end() {
      if (!ended && !closed && !complete) {
        ended = true
        child.stdin.end()
      }
      return done
    },
    cancel() {
      if (closed) return
      closed = true
      lines.close()
      stop(child)
      if (!complete) rejectDone(new Error('Dictation cancelled.'))
    },
  }

  child.stdin.on('error', () => fail('Speech recognizer input stopped.'))
  child.on('error', () => fail('Cannot start native speech recognizer.'))
  lines.on('line', (line) => {
    if (closed || complete) return
    let message: unknown
    try {
      message = JSON.parse(line)
    } catch {
      fail('Invalid native speech recognizer response.')
      return
    }
    if (!isRecord(message)) return
    if (typeof message.error === 'string') {
      fail('Apple speech recognition failed. Check locale and speech assets.')
      return
    }
    if (typeof message.final === 'string') {
      finals = `${finals} ${message.final}`.trim()
      live.onPartial(finals)
    } else if (typeof message.volatile === 'string') {
      live.onPartial(`${finals} ${message.volatile}`.trim())
    } else if (message.done === true && typeof message.text === 'string' && ended) {
      complete = true
      resolveDone(message.text.trim())
    }
  })
  child.on('close', () => {
    if (!closed && !complete) fail('Native speech recognizer stopped without a final transcript.')
    lines.close()
  })
  return live
}
