/**
 * Anthropic provider — uses @anthropic-ai/sdk.
 * Handles Claude models (claude-opus-4-5, claude-sonnet-4-5, …)
 */

import Anthropic from '@anthropic-ai/sdk'
import type { Message } from '../engine/types.js'
import type { Tools } from '../tools/Tool.js'
import { toolsToAPIFormat } from '../tools/Tool.js'
import type { LLMProvider, ProviderResponse, ToolCall, ToolResultItem } from './types.js'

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
  ): Promise<ProviderResponse> {
    const apiMessages = buildAnthropicMessages(messages)
    const apiTools = toolsToAPIFormat(tools) as Anthropic.Tool[]

    const response = await this.client.messages.create(
      {
        model: getModel(),
        max_tokens: getMaxTokens(),
        system: systemPrompt,
        messages: apiMessages,
        tools: apiTools,
      },
      { signal },
    )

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

    const usage = response.usage as { input_tokens: number; output_tokens: number }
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
      stopReason: stopMap[response.stop_reason ?? 'end_turn'] ?? 'end_turn',
    }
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
