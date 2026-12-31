import type { ExtensionContext } from '@earendil-works/pi-coding-agent'

import { modelKey, type ThinkingSetting } from './config.js'

export type Complete = (system: string, user: string, signal: AbortSignal) => Promise<string>

/** Exact provider/id, including IDs containing slashes. Never fall back to ctx.model. */
export function resolveCleanupModel(
  ctx: ExtensionContext,
  configured?: string,
): ReturnType<ExtensionContext['modelRegistry']['getAvailable']>[number] | undefined {
  const key = modelKey(configured)
  if (!key) return undefined
  const matches = (model: { provider: string; id: string }) => model.provider === key.provider && model.id === key.id
  try {
    const available = ctx.modelRegistry.getAvailable().filter((model) => model.api !== 'pi-virtual' && matches(model))
    if (available.length !== 1) return undefined
    if (ctx.scopedModels.length && !ctx.scopedModels.some((entry) => matches(entry.model))) return undefined
    return available[0]
  } catch {
    return undefined
  }
}

export function strictComplete(
  ctx: ExtensionContext,
  configured?: string,
  thinking: ThinkingSetting = 'off',
): Complete | undefined {
  if (!configured || !resolveCleanupModel(ctx, configured)) return undefined
  return async (system, user, signal) => {
    signal.throwIfAborted()
    const model = resolveCleanupModel(ctx, configured)
    if (!model) throw new Error('Configured cleanup model unavailable')
    const stream = ctx.modelRegistry.streamSimple(
      model,
      {
        systemPrompt: system,
        messages: [{ role: 'user', content: [{ type: 'text', text: user }], timestamp: Date.now() }],
      },
      {
        // `off` sends no reasoning option at all.
        ...(thinking === 'off' ? {} : { reasoning: thinking }),
        maxTokens: 2000,
        signal,
        cacheRetention: 'none',
      },
    )
    const message = await stream.result()
    signal.throwIfAborted()
    if (message.stopReason !== 'stop') throw new Error('Cleanup did not finish normally')
    if (message.content.some((block) => block.type === 'toolCall')) throw new Error('Unexpected cleanup tool call')
    return message.content
      .filter((block) => block.type === 'text')
      .map((block) => block.text)
      .join('')
      .trim()
  }
}
