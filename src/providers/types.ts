/**
 * Provider abstraction — normalizes Anthropic vs OpenAI-compatible API differences.
 *
 * Key differences handled here:
 *   Anthropic tools:  { name, description, input_schema }
 *   OpenAI tools:     { type:"function", function:{ name, description, parameters } }
 *
 *   Anthropic tool_use response:  content block { type:"tool_use", id, name, input }
 *   OpenAI tool_use response:     choice.message.tool_calls[{ id, function:{ name, arguments } }]
 *
 *   Anthropic tool_result:        { type:"tool_result", tool_use_id, content }
 *   OpenAI tool_result:           { role:"tool", tool_call_id, content }
 */

import type { Message } from '../engine/types.js'
import type { Tools } from '../tools/Tool.js'

// ── Normalized types shared across providers ──────────────────────────────────

export type ToolCall = {
  id: string
  name: string
  input: Record<string, unknown>
}

export type ToolResultItem = {
  toolCallId: string
  content: string
  isError?: boolean
}

export type ProviderResponse = {
  text: string
  toolCalls: ToolCall[]
  inputTokens: number
  outputTokens: number
  /** Tokens served from prompt cache (Anthropic only) — priced at ~10% of input */
  cacheReadTokens?: number
  /** Tokens written to prompt cache (Anthropic only) — priced at ~125% of input */
  cacheWriteTokens?: number
  stopReason: 'end_turn' | 'tool_use' | 'max_tokens' | 'stop'
}

// ── Provider interface ────────────────────────────────────────────────────────

export interface LLMProvider {
  /** Provider name for display */
  readonly name: string

  /**
   * Send a request and get a normalized response.
   *
   * When `onTextDelta` is provided, the provider SHOULD stream text tokens
   * incrementally by calling it as they arrive, then return the full response
   * as usual. This enables real-time terminal output without changing callers.
   *
   * Ref: Claude Code's streaming API usage — text deltas emitted per token,
   * tool_call arguments accumulated until stream end.
   */
  chat(
    systemPrompt: string,
    messages: Message[],
    tools: Tools,
    signal?: AbortSignal,
    onTextDelta?: (delta: string) => void,
  ): Promise<ProviderResponse>

  /** Build the tool-result turn to append after tool calls */
  buildToolResultMessage(results: ToolResultItem[]): Message
}
