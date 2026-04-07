/**
 * Anthropic provider — uses @anthropic-ai/sdk.
 * Handles Claude models (claude-opus-4-5, claude-sonnet-4-5, …)
 *
 * [NEW] Prompt cache optimization:
 *  Injects cache_control: { type: "ephemeral" } on the system prompt and on
 *  the last tool-result user message. This tells Anthropic to cache the prompt
 *  prefix and reuse it across turns, reducing input token cost by ~90% for
 *  cached tokens.
 *
 *  Reference: Claude Code uses cache_control in system prompt arrays and on
 *  specific message blocks to maximize cache hit rates. The key insight is:
 *  - System prompt rarely changes → cache it
 *  - Tool results accumulate → cache up to the last batch
 *
 * [NEW] Retry: withRetry wraps every API call for 429/503 resilience.
 */

import Anthropic from '@anthropic-ai/sdk'
import type { Message } from '../engine/types.js'
import type { Tools } from '../tools/Tool.js'
import { toolsToAPIFormat } from '../tools/Tool.js'
import type { LLMProvider, ProviderResponse, ToolCall, ToolResultItem } from './types.js'
import { withRetry } from '../utils/retry.js'

const PROMPT_CACHE_ENABLED = process.env['PROMPT_CACHE'] !== 'false'

export class AnthropicProvider implements LLMProvider {
  readonly name = 'Anthropic'
  private client: Anthropic

  constructor(apiKey: string) {
    this.client = new Anthropic({ apiKey })
  }

  async chat(
    systemPrompt: string,
    messages: Message[],
    tools: Tools,
    signal?: AbortSignal,
    onTextDelta?: (delta: string) => void,
  ): Promise<ProviderResponse> {
    const apiMessages = buildAnthropicMessages(messages)
    const apiTools = toolsToAPIFormat(tools) as Anthropic.Tool[]

    // ── Prompt cache injection ─────────────────────────────────────────────
    // Ref: Claude Code cache_control injection on system prompt + last user msg
    const systemParam: Anthropic.TextBlockParam[] | string = PROMPT_CACHE_ENABLED
      ? [{ type: 'text' as const, text: systemPrompt, cache_control: { type: 'ephemeral' as const } }]
      : systemPrompt

    // Mark last user message for caching (tool results accumulate and can be cached)
    if (PROMPT_CACHE_ENABLED && apiMessages.length >= 2) {
      const lastUserIdx = apiMessages.length - 1
      const lastMsg = apiMessages[lastUserIdx]!
      if (lastMsg.role === 'user' && Array.isArray(lastMsg.content)) {
        const blocks = lastMsg.content as unknown as Array<{ cache_control?: unknown }>
        const lastBlock = blocks[blocks.length - 1]
        if (lastBlock) lastBlock.cache_control = { type: 'ephemeral' }
      }
    }

    const createParams = {
      model: getModel(),
      max_tokens: getMaxTokens(),
      system: systemParam,
      messages: apiMessages,
      ...(apiTools.length > 0 && { tools: apiTools }),
    }

    // ── Streaming path (ref: Claude Code token-by-token streaming) ─────────
    // When onTextDelta is provided, use the SDK stream helper so text tokens
    // are emitted incrementally. Tool call inputs arrive as JSON fragments and
    // are accumulated until the stream closes, then parsed once at the end.
    if (onTextDelta) {
      const stream = await withRetry(
        () => this.client.messages.stream(createParams as Parameters<typeof this.client.messages.stream>[0]),
        { label: 'Anthropic', ...(signal !== undefined && { signal }) },
      )

      // Abort the stream if the caller signals cancellation
      if (signal) {
        const onAbort = () => stream.abort()
        signal.addEventListener('abort', onAbort, { once: true })
        stream.on('finalMessage', () => signal.removeEventListener('abort', onAbort))
      }

      for await (const event of stream) {
        if (event.type === 'content_block_delta' && event.delta.type === 'text_delta') {
          onTextDelta(event.delta.text)
        }
      }

      const response = await stream.finalMessage()
      return extractAnthropicResponse(response)
    }

    // ── Non-streaming path (fallback when no onTextDelta) ──────────────────
    const retryOpts = { label: 'Anthropic', ...(signal !== undefined && { signal }) }
    const response = await withRetry(
      () => this.client.messages.create(createParams, { signal }),
      retryOpts,
    ) as Anthropic.Message

    return extractAnthropicResponse(response)
  }

  buildToolResultMessage(results: ToolResultItem[]): Message {
    return {
      role: 'user',
      content: results.map(r => ({
        type: 'tool_result' as const,
        tool_use_id: r.toolCallId,
        content: r.content,
        ...(r.isError && { is_error: true }),
      })),
    }
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function buildAnthropicMessages(messages: Message[]): Anthropic.MessageParam[] {
  const result: Anthropic.MessageParam[] = []

  for (const msg of messages) {
    const content: Anthropic.ContentBlockParam[] =
      typeof msg.content === 'string'
        ? [{ type: 'text', text: msg.content }]
        : msg.content.map(c => {
            if (c.type === 'text') return { type: 'text' as const, text: c.text }
            if (c.type === 'tool_use') {
              return { type: 'tool_use' as const, id: c.id, name: c.name, input: c.input }
            }
            if (c.type === 'tool_result') {
              return {
                type: 'tool_result' as const,
                tool_use_id: c.tool_use_id,
                content: c.content,
                ...(c.is_error && { is_error: true }),
              }
            }
            return { type: 'text' as const, text: JSON.stringify(c) }
          })

    const last = result[result.length - 1]
    if (last && last.role === msg.role && Array.isArray(last.content)) {
      ;(last.content as Anthropic.ContentBlockParam[]).push(...content)
    } else {
      result.push({ role: msg.role, content })
    }
  }
  return result
}

function getModel(): string {
  return process.env['ASSISTANT_MODEL'] ?? 'claude-opus-4-5'
}

function getMaxTokens(): number {
  return parseInt(process.env['ASSISTANT_MAX_TOKENS'] ?? '8192', 10)
}

/** Extract normalized ProviderResponse from a completed Anthropic Message */
function extractAnthropicResponse(response: Anthropic.Message): ProviderResponse {
  let text = ''
  const toolCalls: ToolCall[] = []

  for (const block of response.content) {
    if (block.type === 'text') {
      text += block.text
    } else if (block.type === 'tool_use') {
      toolCalls.push({
        id: block.id,
        name: block.name,
        input: block.input as Record<string, unknown>,
      })
    }
  }

  // Extended usage includes cache tokens (ref: Claude Code usage tracking)
  const usage = response.usage as {
    input_tokens: number
    output_tokens: number
    cache_creation_input_tokens?: number
    cache_read_input_tokens?: number
  }

  const stopMap: Record<string, ProviderResponse['stopReason']> = {
    end_turn: 'end_turn',
    tool_use: 'tool_use',
    max_tokens: 'max_tokens',
    stop_sequence: 'stop',
  }

  return {
    text,
    toolCalls,
    inputTokens: usage.input_tokens,
    outputTokens: usage.output_tokens,
    cacheReadTokens: usage.cache_read_input_tokens ?? 0,
    cacheWriteTokens: usage.cache_creation_input_tokens ?? 0,
    stopReason: stopMap[response.stop_reason ?? 'end_turn'] ?? 'end_turn',
  }
}
