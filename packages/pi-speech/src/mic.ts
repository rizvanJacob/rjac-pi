import { spawn } from 'node:child_process'
import { accessSync, constants } from 'node:fs'

import type { SpeechConfig } from './config.js'

export const MIC_RATE = 16000

function ffmpegPath(configured?: string): string {
  for (const candidate of configured
    ? [configured]
    : ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg']) {
    try {
      accessSync(candidate, constants.X_OK)
      return candidate
    } catch {
      /* next fixed location */
    }
  }
  throw new Error('Install ffmpeg (brew install ffmpeg) or set its absolute path in pi-speech/config.json.')
}

export interface Mic {
  stop(): void
}

export function startMic(config: SpeechConfig, onData: (pcm: Buffer) => void, onError: (message: string) => void): Mic {
  if (process.platform !== 'darwin') throw new Error('Pi Speech requires macOS 26 or later.')
  const ffmpeg = ffmpegPath(config.ffmpeg)
  const child = spawn(
    ffmpeg,
    [
      '-hide_banner',
      '-loglevel',
      'error',
      '-nostdin',
      '-f',
      'avfoundation',
      '-i',
      `:${config.microphone ?? 'default'}`,
      '-ac',
      '1',
      '-ar',
      String(MIC_RATE),
      '-f',
      's16le',
      '-',
    ],
    { stdio: ['ignore', 'pipe', 'pipe'] },
  )
  let stopped = false
  child.stderr.resume()
  child.stdout.on('data', (chunk: Buffer) => {
    if (!stopped) onData(chunk)
  })
  const fail = () => {
    if (!stopped) {
      stopped = true
      onError('Microphone unavailable. Check macOS Privacy & Security → Microphone and the configured input.')
    }
  }
  child.on('error', fail)
  child.on('close', fail)
  return {
    stop() {
      stopped = true
      if (child.exitCode !== null || child.signalCode !== null) return
      child.kill('SIGINT')
      const timer = setTimeout(() => child.kill('SIGKILL'), 1000)
      timer.unref()
      child.once('close', () => clearTimeout(timer))
    },
  }
}
