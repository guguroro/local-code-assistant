/**
 * OpenAI-compatible provider — supports DeepSeek, OpenAI, and any OpenAI-format API.
 *
 * Key format differences from Anthropic handled here:
 *   1. Tool definition:  { type:"function", function:{ name, description, parameters } }
 *   2. Tool call in response: choice.message.tool_calls[{ id, function:{ name, arguments(JSON string) } }]
 *   3. Tool result message:   { role:"tool", tool_call_id, content }
 *   4. System prompt:         { role:"system", content } in messages array (not separate field)
 *   5. Assistant tool_use persisted: { role:"assistant", tool_calls:[...] }
 */

import OpenAI from 'openai'
import type { Message, MessageContent } from '../engine/types.js'
import type { Tools } from '../tools/Tool.js'
import { toolsToAPIFormat } from '../tools/Tool.js'
import type { LLMProvider, ProviderResponse, ToolCall, ToolResultItem } from './types.js'
import { withRetry } from '../utils/retry.js'

export type OpenAICompatConfig = {
  apiKey: string
  baseURL: string
  model: string
  maxTokens?: number
  /** Display name, e.g. "DeepSeek" */
  providerName?: string
}

export class OpenAICompatProvider implements LLMProvider {
  readonly name: string
  private client: OpenAI
  private model: string
  private maxTokens: number

  constructor(config: OpenAICompatConfig) {
    this.name = config.providerName ?? 'OpenAI-compat'
    this.model = config.model
    this.maxTokens = config.maxTokens ?? 8192
    this.client = new OpenAI({
      apiKey: config.apiKey,
      baseURL: config.baseURL,
    })
  }

  async chat(
    systemPrompt: string,
    messages: Message[],
    tools: Tools,
    signal?: AbortSignal,
    onTextDelta?: (delta: string) => void,
  ): Promise<ProviderResponse> {
    const apiTools = toOpenAITools(toolsToAPIFormat(tools))
    const apiMessages = buildOpenAIMessages(systemPrompt, messages)

    const baseParams = {
      model: this.model,
      max_tokens: this.maxTokens,
      messages: apiMessages,
      ...(apiTools.length > 0 && { tools: apiTools, tool_choice: 'auto' as const }),
    }

    const retryOpts = { label: this.name, ...(signal !== undefined && { signal }) }

    // ── Streaming path ─────────────────────────────────────────────────────
    // OpenAI tool_call arguments arrive as JSON string fragments across chunks.
    // We accumulate them in a map keyed by index, then parse once at the end.
    // Ref: Claude Code's streaming tool call accumulation pattern.
    if (onTextDelta) {
      const stream = await withRetry(
        () => this.client.chat.completions.create(
          { ...baseParams, stream: true },
          { signal },
        ),
        retryOpts,
      )

      let fullText = ''
      let finishReason = 'stop'

      // Accumulate tool call fragments: index → { id, name, arguments }
      const toolCallAccum = new Map<number, { id: string; name: string; arguments: string }>()

      for await (const chunk of stream) {
        if (signal?.aborted) break

        const delta = chunk.choices[0]?.delta
        if (!delta) continue

        // Stream text tokens immediately
        if (delta.content) {
          fullText += delta.content
          onTextDelta(delta.content)
        }

        // Accumulate tool call argument fragments
        if (delta.tool_calls) {
          for (const tc of delta.tool_calls) {
            const idx = tc.index ?? 0
            if (!toolCallAccum.has(idx)) {
              toolCallAccum.set(idx, {
                id: (tc as {id?: string}).id ?? '',
                name: (tc.function as {name?: string})?.name ?? '',
                arguments: '',
              })
            }
            const entry = toolCallAccum.get(idx)!
            entry.arguments += (tc.function as {arguments?: string})?.arguments ?? ''
          }
        }

        const fr = chunk.choices[0]?.finish_reason
        if (fr) finishReason = fr
      }

      const toolCalls: ToolCall[] = Array.from(toolCallAccum.values()).map(tc => ({
        id: tc.id,
        name: tc.name,
        input: safeParseJSON(tc.arguments),
      }))

      const finishMap: Record<string, ProviderResponse['stopReason']> = {
        stop: 'end_turn', tool_calls: 'tool_use', length: 'max_tokens',
      }

      return {
        text: fullText,
        toolCalls,
        inputTokens: 0, // streaming usage not available in all OpenAI-compat APIs
        outputTokens: 0,
        stopReason: finishMap[finishReason] ?? 'end_turn',
      }
    }

    // ── Non-streaming path ─────────────────────────────────────────────────
    const createParams: OpenAI.Chat.ChatCompletionCreateParamsNonStreaming = baseParams
    const response = await withRetry(
      () => this.client.chat.completions.create(createParams, { signal }),
      retryOpts,
    )

    const choice = response.choices[0]
    if (!choice) throw new Error('No choices in OpenAI response')

    const msg = choice.message
    const text = msg.content ?? ''
    const toolCalls: ToolCall[] = (msg.tool_calls ?? []).map(tc => {
      const fn = (tc as unknown as { id: string; function: { name: string; arguments: string } })
      return { id: fn.id, name: fn.function.name, input: safeParseJSON(fn.function.arguments) }
    })

    const usage = response.usage
    const finishMap: Record<string, ProviderResponse['stopReason']> = {
      stop: 'end_turn', tool_calls: 'tool_use', length: 'max_tokens',
    }

    return {
      text,
      toolCalls,
      inputTokens: usage?.prompt_tokens ?? 0,
      outputTokens: usage?.completion_tokens ?? 0,
      stopReason: finishMap[choice.finish_reason ?? 'stop'] ?? 'end_turn',
    }
  }

  /**
   * OpenAI tool result format: { role:"tool", tool_call_id, content }
   * Note: these must appear immediately after the assistant message that had tool_calls.
   */
  buildToolResultMessage(results: ToolResultItem[]): Message {
    // OpenAI requires one "tool" message per tool call result
    // We encode them all into the content array using our internal type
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

/** Convert our generic tool schema array to OpenAI function tool format */
function toOpenAITools(tools: object[]): OpenAI.Chat.ChatCompletionTool[] {
  return tools.map(t => {
    const tool = t as { name: string; description: string; input_schema: Record<string, unknown> }
    return {
      type: 'function' as const,
      function: {
        name: tool.name,
        description: tool.description,
        parameters: tool.input_schema as OpenAI.FunctionParameters,
      },
    }
  })
}

/**
 * Build OpenAI messages array including system prompt and converting
 * our internal tool_use / tool_result blocks to OpenAI format.
 */
function buildOpenAIMessages(
  systemPrompt: string,
  messages: Message[],
): OpenAI.Chat.ChatCompletionMessageParam[] {
  const result: OpenAI.Chat.ChatCompletionMessageParam[] = [
    { role: 'system', content: systemPrompt },
  ]

  for (const msg of messages) {
    const content = msg.content

    if (typeof content === 'string') {
      result.push({ role: msg.role as 'user' | 'assistant', content })
      continue
    }

    // Check if this is a tool_result turn (user message with tool results)
    const toolResults = content.filter(c => c.type === 'tool_result')
    if (toolResults.length > 0 && msg.role === 'user') {
      for (const tr of toolResults) {
        if (tr.type === 'tool_result') {
          result.push({
            role: 'tool',
            tool_call_id: tr.tool_use_id,
            content: tr.content,
          })
        }
      }
      continue
    }

    // Check if this is an assistant message with tool_use blocks
    const textBlocks = content.filter((c): c is Extract<MessageContent, {type:'text'}> => c.type === 'text')
    const toolUseBlocks = content.filter((c): c is Extract<MessageContent, {type:'tool_use'}> => c.type === 'tool_use')

    if (msg.role === 'assistant' && toolUseBlocks.length > 0) {
      result.push({
        role: 'assistant',
        content: textBlocks.map(b => b.text).join('') || null,
        tool_calls: toolUseBlocks.map(tu => ({
          id: tu.id,
          type: 'function' as const,
          function: {
            name: tu.name,
            arguments: JSON.stringify(tu.input),
          },
        })),
      })
      continue
    }

    // Plain text message
    const text = textBlocks.map(b => b.text).join('') ||
      content.map(c => ('text' in c ? c.text : JSON.stringify(c))).join('')
    result.push({ role: msg.role as 'user' | 'assistant', content: text })
  }

  return result
}

function safeParseJSON(s: string): Record<string, unknown> {
  try { return JSON.parse(s) } catch { return {} }
}
