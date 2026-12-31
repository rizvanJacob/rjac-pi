import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

import { registerDebugTools } from './debug.js'
import { registerDictation } from './dictation.js'

export type { PiSpeechSettings } from './config.js'

export default function piSpeech(pi: ExtensionAPI): void {
  registerDebugTools(pi, registerDictation(pi))
}
