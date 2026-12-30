import path from 'node:path'

import { getAgentDir, SettingsManager } from '@earendil-works/pi-coding-agent'

export const SETTINGS_KEY = 'speech'

/** The documented `speech` key in Pi's global and workspace `settings.json`. All keys are optional. */
export interface PiSpeechSettings {
  locale?: string
  model?: string | null
  thinking?: ThinkingSetting
  ffmpeg?: string
  microphone?: string
  cleanupPrompt?: string
}

// Mirrors MODEL_THINKING_LEVELS in @earendil-works/pi-ai, which isn't a dependency of this package.
export const THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type ThinkingSetting = (typeof THINKING_LEVELS)[number]

export interface SpeechConfig {
  locale?: string
  model?: string
  thinking?: ThinkingSetting
  ffmpeg?: string
  microphone?: string
  cleanupPrompt?: string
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
  if (raw.thinking !== undefined) {
    if (THINKING_LEVELS.includes(raw.thinking as ThinkingSetting)) config.thinking = raw.thinking as ThinkingSetting
    else warnings.push('Invalid cleanup thinking level; using off.')
  }
  if (raw.cleanupPrompt !== undefined) {
    const prompt = raw.cleanupPrompt
    // eslint-disable-next-line no-control-regex -- Newline and tab are the only allowed control characters.
    const unsafe = /[\x00-\x08\x0b-\x1f\x7f]/
    if (typeof prompt === 'string' && prompt.trim() && prompt.length <= 8000 && !unsafe.test(prompt))
      config.cleanupPrompt = prompt
    else warnings.push('Invalid cleanup prompt; using the built-in prompt.')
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

/** Pi merges global and workspace settings (workspace wins); an untrusted project contributes nothing. */
export function loadSettings(cwd: string, projectTrusted: boolean, agentDir = getAgentDir()): LoadedConfig {
  let value: unknown
  try {
    const settings = SettingsManager.create(cwd, agentDir, { projectTrusted }).getSettings() as Record<string, unknown>
    value = settings[SETTINGS_KEY]
  } catch {
    return { config: {}, warnings: ['Unable to load pi-speech settings; using defaults.'] }
  }
  return value === undefined ? { config: {}, warnings: [] } : parseConfig(value)
}
