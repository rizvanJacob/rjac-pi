import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'

import type { RecordingResult } from './dictation.js'
import { matchNames, recognizerHints } from './matching.js'
import type { Vocabulary, VocabularyStatus } from './vocab.js'

// Debug-only: registered inactive; a session opts in via `defaultTools`/Lockdown `customTools`.
type ToolParameters = Parameters<ExtensionAPI['registerTool']>[0]['parameters']

export interface DebugSource {
  vocabulary(): Promise<Vocabulary> | undefined
  status(): VocabularyStatus
  last(): RecordingResult | undefined
}

const text = (value: unknown) => ({
  content: [{ type: 'text' as const, text: JSON.stringify(value, null, 2) }],
  details: {},
})

export function registerDebugTools(pi: ExtensionAPI, source: DebugSource): void {
  pi.registerTool({
    name: 'describe_vocab',
    label: 'Describe Vocabulary',
    description:
      'Debug pi-speech: vocabulary status, counts, recognizer hints, and files/symbols (optionally filtered). ' +
      'Pass `transcript` to see the cleanup candidates it would match. Waits for a running scan.',
    defaultActive: false,
    parameters: {
      type: 'object',
      properties: {
        filter: {
          type: 'string',
          description: 'Case-insensitive substring of file paths, and of symbol names or their paths.',
        },
        limit: { type: 'number', description: 'Max files and symbols listed (default 50).' },
        transcript: { type: 'string', description: 'Spoken text to match against the vocabulary.' },
      },
    } as ToolParameters,
    async execute(_id, params) {
      const { filter, limit, transcript } = params as {
        filter?: string | null
        limit?: number | null
        transcript?: string | null
      }
      const max = limit ?? 50
      const pending = source.vocabulary()
      if (!pending)
        return text({ status: source.status(), note: 'No vocabulary cache (non-interactive or unsupported session).' })
      const v = await pending
      const needle = (filter ?? '').toLowerCase()
      const files = v.files.filter((f) => f.path.toLowerCase().includes(needle))
      const symbols = v.symbols.filter((s) => `${s.name} ${s.path}`.toLowerCase().includes(needle))
      return text({
        status: source.status(),
        counts: { files: v.files.length, symbols: v.symbols.length, localHints: v.localHints.length },
        localHints: v.localHints,
        recognizerHints: recognizerHints(v),
        matched: { files: files.length, symbols: symbols.length },
        files: files.slice(0, max).map((f) => f.path),
        symbols: symbols.slice(0, max).map((s) => `${s.name} (${s.path})`),
        ...(transcript ? { candidates: matchNames(transcript, v, 30) } : {}),
      })
    },
  })

  pi.registerTool({
    name: 'describe_last_dictation',
    label: 'Describe Last Dictation',
    description: 'Debug pi-speech: raw and cleaned text of the last dictation in this session.',
    defaultActive: false,
    parameters: { type: 'object', properties: {} } as ToolParameters,
    async execute() {
      const last = source.last()
      return text(last ?? { note: 'No recent dictation.' })
    },
  })
}
