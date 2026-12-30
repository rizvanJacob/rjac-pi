import type { ExtensionAPI } from '@earendil-works/pi-coding-agent'
import { describe, expect, it } from 'vitest'

import { registerDebugTools } from '../debug.js'
import type { RecordingResult } from '../dictation.js'
import type { Vocabulary } from '../vocab.js'

type Tool = {
  name: string
  defaultActive?: boolean
  execute(id: string, params: unknown): Promise<{ content: { text: string }[] }>
}

function setup(vocabulary: Vocabulary | undefined, last?: RecordingResult) {
  const tools = new Map<string, Tool>()
  const pi = { registerTool: (tool: Tool) => tools.set(tool.name, tool) } as unknown as ExtensionAPI
  registerDebugTools(pi, {
    vocabulary: () => (vocabulary ? Promise.resolve(vocabulary) : undefined),
    status: () => (vocabulary ? 'ready' : 'none'),
    last: () => last,
  })
  const call = async (name: string, params: unknown = {}) =>
    JSON.parse((await tools.get(name)!.execute('id', params)).content[0]!.text) as Record<string, unknown>
  return { tools, call }
}

describe('debug tools', () => {
  const vocabulary: Vocabulary = {
    files: [
      { path: 'src/auth.ts', source: '/w/src/auth.ts' },
      { path: 'README.md', source: '/w/README.md' },
    ],
    symbols: [{ name: 'getUserById', path: 'src/auth.ts', source: '/w/src/auth.ts' }],
    localHints: ['work'],
  }

  it('registers both tools inactive', () => {
    const { tools } = setup(vocabulary)
    expect([...tools.values()].map((t) => [t.name, t.defaultActive])).toEqual([
      ['describe_vocab', false],
      ['describe_last_dictation', false],
    ])
  })

  it('describe_vocab reports counts, filters and transcript candidates', async () => {
    const { call } = setup(vocabulary)
    const all = await call('describe_vocab')
    expect(all).toMatchObject({ status: 'ready', counts: { files: 2, symbols: 1, localHints: 1 } })
    const filtered = await call('describe_vocab', { filter: 'AUTH', transcript: 'fix get user by id' })
    expect(filtered).toMatchObject({ files: ['src/auth.ts'], symbols: ['getUserById (src/auth.ts)'] })
    expect(filtered.candidates).toEqual(expect.arrayContaining([expect.objectContaining({ name: 'getUserById' })]))
    expect(await setup(undefined).call('describe_vocab')).toMatchObject({ status: 'none' })
  })

  it('describe_last_dictation returns raw and cleaned text, or a note', async () => {
    const last = { before: '', raw: 'um fix it', text: 'Fix it.', cleaned: true, unavailable: false }
    expect(await setup(vocabulary, last).call('describe_last_dictation')).toEqual(last)
    expect(await setup(vocabulary).call('describe_last_dictation')).toEqual({ note: 'No recent dictation.' })
  })
})
