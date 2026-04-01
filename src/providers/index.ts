/**
 * Provider factory — picks the right provider from environment variables.
 *
 * Env vars:
 *   ANTHROPIC_API_KEY   → AnthropicProvider
 *   DEEPSEEK_API_KEY    → OpenAICompatProvider (DeepSeek)
 *   OPENAI_API_KEY      → OpenAICompatProvider (OpenAI)
 *   OPENAI_COMPAT_KEY + OPENAI_COMPAT_BASE_URL + OPENAI_COMPAT_MODEL → custom
 */

import { AnthropicProvider } from './AnthropicProvider.js'
import { OpenAICompatProvider } from './OpenAICompatProvider.js'
import type { LLMProvider } from './types.js'

export type { LLMProvider }
export { AnthropicProvider } from './AnthropicProvider.js'
export { OpenAICompatProvider } from './OpenAICompatProvider.js'

export function createProvider(): LLMProvider {
  // DeepSeek (OpenAI-compatible)
  if (process.env['DEEPSEEK_API_KEY']) {
    const model = process.env['ASSISTANT_MODEL'] ?? 'deepseek-chat'
    return new OpenAICompatProvider({
      apiKey: process.env['DEEPSEEK_API_KEY'],
      baseURL: 'https://api.deepseek.com/v1',
      model,
      maxTokens: parseInt(process.env['ASSISTANT_MAX_TOKENS'] ?? '8192', 10),
      providerName: 'DeepSeek',
    })
  }

  // Generic OpenAI-compatible (any provider with OPENAI_COMPAT_ prefix)
  if (process.env['OPENAI_COMPAT_KEY']) {
    return new OpenAICompatProvider({
      apiKey: process.env['OPENAI_COMPAT_KEY'],
      baseURL: process.env['OPENAI_COMPAT_BASE_URL'] ?? 'https://api.openai.com/v1',
      model: process.env['OPENAI_COMPAT_MODEL'] ?? process.env['ASSISTANT_MODEL'] ?? 'gpt-4o',
      maxTokens: parseInt(process.env['ASSISTANT_MAX_TOKENS'] ?? '8192', 10),
      providerName: process.env['OPENAI_COMPAT_NAME'] ?? 'OpenAI-compat',
    })
  }

  // OpenAI native
  if (process.env['OPENAI_API_KEY']) {
    const model = process.env['ASSISTANT_MODEL'] ?? 'gpt-4o'
    return new OpenAICompatProvider({
      apiKey: process.env['OPENAI_API_KEY'],
      baseURL: 'https://api.openai.com/v1',
      model,
      maxTokens: parseInt(process.env['ASSISTANT_MAX_TOKENS'] ?? '8192', 10),
      providerName: 'OpenAI',
    })
  }

  // Anthropic (default)
  if (process.env['ANTHROPIC_API_KEY']) {
    return new AnthropicProvider(process.env['ANTHROPIC_API_KEY'])
  }

  throw new Error(
    'No API key found. Set one of: DEEPSEEK_API_KEY, OPENAI_API_KEY, ANTHROPIC_API_KEY',
  )
}
