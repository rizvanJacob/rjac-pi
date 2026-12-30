import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

import { registerDebugTools } from './debug.js'
import { registerDictation } from './dictation.js'

export default function piSpeech(pi: ExtensionAPI): void {
  registerDebugTools(pi, registerDictation(pi))
}
