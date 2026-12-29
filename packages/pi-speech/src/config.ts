import { readFileSync } from 'node:fs'
import path from 'node:path'

import { getAgentDir } from '@earendil-works/pi-coding-agent'

export interface SpeechConfig {
  locale?: string
  model?: string
  ffmpeg?: string
  microphone?: string
}

export interface LoadedConfig {
  config: SpeechConfig
  warnings: string[]
}

export function speechDir(): string {
  return path.join(getAgentDir(), 'pi-speech')
}

export function modelKey(value: unknown): { provider: string; id: string } | undefined {
  if (typeof value !== 'string' || value.length > 256 || /\s/.test(value)) return
  const slash = value.indexOf('/')
  if (slash <= 0 || slash === value.length - 1) return
  return { provider: value.slice(0, slash), id: value.slice(slash + 1) }
}

export function parseConfig(value: unknown): LoadedConfig {
  const config: SpeechConfig = {}
  const warnings: string[] = []
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    return { config, warnings: ['Invalid pi-speech config; using raw dictation and default settings.'] }
  const raw = value as Record<string, unknown>
  if (raw.model !== undefined && raw.model !== null) {
    if (modelKey(raw.model) && typeof raw.model === 'string') config.model = raw.model
    else warnings.push('Invalid cleanup model; cleanup disabled.')
  }
  if (raw.locale !== undefined) {
    if (typeof raw.locale === 'string' && /^[A-Za-z0-9-]{2,64}$/.test(raw.locale)) config.locale = raw.locale
    else warnings.push('Invalid recognition locale; using system locale.')
  }
  if (raw.ffmpeg !== undefined) {
    if (typeof raw.ffmpeg === 'string' && path.isAbsolute(raw.ffmpeg) && !raw.ffmpeg.includes('\0'))
      config.ffmpeg = raw.ffmpeg
    else warnings.push('Invalid ffmpeg path; using the standard macOS locations.')
  }
  if (raw.microphone !== undefined) {
    if (typeof raw.microphone === 'string' && /^(?:default|[0-9]{1,3})$/.test(raw.microphone))
      config.microphone = raw.microphone
    else warnings.push('Invalid microphone selector; using default input.')
  }
  return { config, warnings }
}

/** Read only the user agent directory. No project overrides or migration. */
export function loadConfig(dir = speechDir()): LoadedConfig {
  try {
    return parseConfig(JSON.parse(readFileSync(path.join(dir, 'config.json'), 'utf8')))
  } catch (error) {
    if ((error as { code?: unknown }).code === 'ENOENT') return { config: {}, warnings: [] }
    return { config: {}, warnings: ['Unable to load pi-speech config; cleanup disabled.'] }
  }
}
