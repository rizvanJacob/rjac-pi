import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

import { registerDictation } from './dictation.js'

export default function piSpeech(pi: ExtensionAPI): void {
  registerDictation(pi)
}
