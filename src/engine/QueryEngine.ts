/**
 * QueryEngine — owns the query lifecycle and session state.
 *
 * Design references:
 *  - src/QueryEngine.ts (class structure, submitMessage, permissionDenials tracking)
 *
 * Key patterns borrowed:
 *  1. One QueryEngine per conversation; state (messages, usage, file cache) persists
 *     across turns via submitMessage() (ref: QueryEngine.ts "One QueryEngine per
 *     conversation. Each submitMessage() call starts a new turn.")
 *  2. canUseTool wrapped to track denials for reporting
 *  3. Async generator: each submitMessage yields streaming events to the caller
 *  4. Abort controller per turn; a new controller is created if the caller doesn't provide one
 *  5. Session is persisted after each turn (ref: flushSessionStorage pattern)
 *  6. Tool execution: parse tool_use blocks → call tool → append tool_result
 *  7. maxTurns guard to prevent runaway loops
 */

import Anthropic from '@anthropic-ai/sdk'
import chalk from 'chalk'
import type { Message, TokenUsage, CostRecord } from './types.js'
import type { Tools } from '../tools/Tool.js'
import { findToolByName, toolsToAPIFormat } from '../tools/Tool.js'
import type { PermissionManager } from '../permissions/PermissionManager.js'
import type { HookRunner } from '../hooks/HookRunner.js'
import type { Session } from './types.js'
import { appendMessage, saveSession } from '../session/SessionStorage.js'
import { buildSystemContext } from '../context/SystemContext.js'
import { calculateCostUSD } from '../utils/cost.js'
import { logDebug, logError } from '../utils/logger.js'

const DEFAULT_MAX_TURNS = 50
const DEFAULT_MODEL = process.env['ASSISTANT_MODEL'] ?? 'claude-opus-4-5'
const DEFAULT_MAX_TOKENS = parseInt(process.env['ASSISTANT_MAX_TOKENS'] ?? '8192', 10)

// ── Engine config (ref: QueryEngine.ts QueryEngineConfig) ─────────────────────

export type QueryEngineConfig = {
  session: Session
  tools: Tools
  permissionManager: PermissionManager
  hookRunner?: HookRunner | undefined
  maxTurns?: number | undefined
  /** Override model for this session */
  model?: string | undefined
  /** Replace the default system prompt entirely */
  customSystemPrompt?: string | undefined
  /** Append extra text after the default system prompt */
  appendSystemPrompt?: string | undefined
}

// ── Streaming event types (simplified SDK messages) ───────────────────────────

export type EngineEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'tool_start'; toolName: string; toolUseId: string }
  | { type: 'tool_end'; toolName: string; toolUseId: string; output: string; isError: boolean }
  | { type: 'turn_end'; usage: TokenUsage; costUSD: number }
  | { type: 'error'; message: string }

// ── QueryEngine ───────────────────────────────────────────────────────────────

export class QueryEngine {
  private config: QueryEngineConfig
  private client: Anthropic
  private abortController: AbortController
  private costRecords: CostRecord[] = []

  constructor(config: QueryEngineConfig) {
    this.config = config
    this.client = new Anthropic({
      apiKey: process.env['ANTHROPIC_API_KEY'],
    })
    this.abortController = new AbortController()
  }

  get session(): Session {
    return this.config.session
  }

  get totalCostUSD(): number {
    return this.costRecords.reduce((s, r) => s + r.costUSD, 0)
  }

  get costRecordsList(): CostRecord[] {
    return this.costRecords
  }

  abort(): void {
    this.abortController.abort()
    // Create a fresh controller for the next turn
    this.abortController = new AbortController()
  }

  /**
   * Submit a user message and run the agentic loop until the model stops
   * requesting tool calls.
   *
   * Yields EngineEvent objects for the REPL to display in real time.
   * Ref: QueryEngine.ts submitMessage() async generator pattern.
   */
  async *submitMessage(
    userInput: string,
    abortController?: AbortController,
  ): AsyncGenerator<EngineEvent> {
    const ctrl = abortController ?? this.abortController
    const model = this.config.model ?? DEFAULT_MODEL
    const { session, tools, permissionManager, hookRunner } = this.config
    const cwd = session.cwd

    // Fire SessionStart hook on first message
    if (session.messages.length === 0 && hookRunner) {
      await hookRunner.run('SessionStart', {
        event: 'SessionStart',
        session_id: session.id,
        cwd,
      })
    }

    // Append user message to session history
    const userMsg: Message = { role: 'user', content: userInput }
    appendMessage(session, userMsg)

    // Build system prompt (ref: fetchSystemPromptParts in QueryEngine.ts)
    const { systemPrompt, userContext } = buildSystemContext(cwd, model)
    const finalSystemPrompt = this.config.customSystemPrompt
      ? [this.config.customSystemPrompt, this.config.appendSystemPrompt]
          .filter(Boolean)
          .join('\n\n')
      : [systemPrompt, userContext, this.config.appendSystemPrompt]
          .filter(Boolean)
          .join('\n\n')

    const apiTools = toolsToAPIFormat(tools)
    let turnCount = 0
    const maxTurns = this.config.maxTurns ?? DEFAULT_MAX_TURNS

    // ── Agentic loop ────────────────────────────────────────────────────────
    // Runs until the model produces a stop_reason of "end_turn" (no more tool calls)
    // or maxTurns is exceeded. Mirrors the main query loop in src/query.ts.
    while (turnCount < maxTurns) {
      if (ctrl.signal.aborted) {
        yield { type: 'error', message: 'Aborted' }
        return
      }

      turnCount++

      // Build API messages from session history
      // Filter out non-API message types and normalize format
      const apiMessages = buildAPIMessages(session.messages)

      logDebug('api_request', { model, turn: turnCount, messages: apiMessages.length })

      let response: Anthropic.Message
      const startTime = Date.now()
      try {
        response = await this.client.messages.create(
          {
            model,
            max_tokens: DEFAULT_MAX_TOKENS,
            system: finalSystemPrompt,
            messages: apiMessages,
            tools: apiTools as Anthropic.Tool[],
          },
          { signal: ctrl.signal },
        )
      } catch (err: unknown) {
        const e = err as { status?: number; message?: string; name?: string }
        if (e.name === 'AbortError') {
          yield { type: 'error', message: 'Request aborted' }
          return
        }
        const msg = e.message ?? String(err)
        yield { type: 'error', message: `API error: ${msg}` }
        logError(err)
        return
      }

      const durationMs = Date.now() - startTime

      // Track usage (ref: cost-tracker.ts updateUsage)
      const rawUsage = response.usage as {
        input_tokens: number
        output_tokens: number
        cache_read_input_tokens?: number
        cache_creation_input_tokens?: number
      }
      const usage: TokenUsage = {
        inputTokens: rawUsage.input_tokens,
        outputTokens: rawUsage.output_tokens,
        cacheReadTokens: rawUsage.cache_read_input_tokens ?? 0,
        cacheWriteTokens: rawUsage.cache_creation_input_tokens ?? 0,
      }
      const costUSD = calculateCostUSD(model, usage)
      this.costRecords.push({ model, usage, costUSD, durationMs })

      // Collect assistant content blocks
      const assistantContent: Message['content'] = []
      let hasToolUse = false

      for (const block of response.content) {
        if (block.type === 'text') {
          yield { type: 'text_delta', text: block.text }
          assistantContent.push({ type: 'text', text: block.text })
        } else if (block.type === 'tool_use') {
          hasToolUse = true
          assistantContent.push({
            type: 'tool_use',
            id: block.id,
            name: block.name,
            input: block.input as Record<string, unknown>,
          })
        }
      }

      // Persist assistant message
      const assistantMsg: Message = { role: 'assistant', content: assistantContent }
      appendMessage(session, assistantMsg)

      // If no tool calls, the model is done for this turn
      if (!hasToolUse || response.stop_reason === 'end_turn') {
        yield { type: 'turn_end', usage, costUSD }
        saveSession(session)
        return
      }

      // ── Execute tool calls ──────────────────────────────────────────────
      // Ref: query.ts tool dispatch loop
      const toolResults: Array<{
        type: 'tool_result'
        tool_use_id: string
        content: string
        is_error?: boolean
      }> = []

      for (const block of assistantContent) {
        if (block.type !== 'tool_use') continue

        const { id: toolUseId, name: toolName, input } = block
        yield { type: 'tool_start', toolName, toolUseId }

        // Fire PreToolCall hook
        if (hookRunner) {
          await hookRunner.run('PreToolCall', {
            event: 'PreToolCall',
            tool_name: toolName,
            tool_input: input,
            session_id: session.id,
            cwd,
          })
        }

        const tool = findToolByName(tools, toolName)
        let output: string
        let isError = false

        if (!tool) {
          output = `Error: Unknown tool "${toolName}"`
          isError = true
        } else {
          // Validate input with Zod schema
          const parsed = tool.inputSchema.safeParse(input)
          if (!parsed.success) {
            output = `Error: Invalid input for ${toolName}: ${parsed.error.message}`
            isError = true
          } else {
            try {
              const result = await tool.call(parsed.data, {
                cwd,
                permissionManager,
                signal: ctrl.signal,
              })
              output = result.output
              isError = result.isError ?? false
            } catch (err) {
              output = `Error executing ${toolName}: ${err}`
              isError = true
            }
          }
        }

        // Fire PostToolCall hook
        if (hookRunner) {
          await hookRunner.run(isError ? 'OnError' : 'PostToolCall', {
            event: isError ? 'OnError' : 'PostToolCall',
            tool_name: toolName,
            tool_input: input,
            tool_output: output,
            session_id: session.id,
            cwd,
          })
        }

        yield { type: 'tool_end', toolName, toolUseId, output, isError }

        toolResults.push({
          type: 'tool_result',
          tool_use_id: toolUseId,
          content: output,
          ...(isError && { is_error: true }),
        })
      }

      // Append tool results as a user message (Anthropic tool_result format)
      const toolResultMsg: Message = {
        role: 'user',
        content: toolResults,
      }
      appendMessage(session, toolResultMsg)

      // yield turn_end at the end of each agentic loop iteration
      yield { type: 'turn_end', usage, costUSD }
    }

    // Exceeded max turns
    yield {
      type: 'error',
      message: `Max turns (${maxTurns}) reached. Start a new message to continue.`,
    }
    saveSession(session)
  }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

/**
 * Convert session messages to Anthropic API format.
 * Filters out internal message types; merges consecutive same-role messages.
 */
function buildAPIMessages(messages: Message[]): Anthropic.MessageParam[] {
  const result: Anthropic.MessageParam[] = []

  for (const msg of messages) {
    // Normalize string content to array of text blocks
    const content: Anthropic.ContentBlockParam[] =
      typeof msg.content === 'string'
        ? [{ type: 'text', text: msg.content }]
        : msg.content.map(c => {
            if (c.type === 'text') {
              return { type: 'text' as const, text: c.text }
            }
            if (c.type === 'tool_use') {
              return {
                type: 'tool_use' as const,
                id: c.id,
                name: c.name,
                input: c.input,
              }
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

    // Merge consecutive same-role messages (Anthropic requires alternating roles)
    const last = result[result.length - 1]
    if (last && last.role === msg.role && Array.isArray(last.content)) {
      ;(last.content as Anthropic.ContentBlockParam[]).push(...content)
    } else {
      result.push({ role: msg.role, content })
    }
  }

  return result
}
