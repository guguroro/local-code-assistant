/**
 * QueryEngine — owns the query lifecycle and session state.
 *
 * Design references:
 *  - src/QueryEngine.ts (class structure, submitMessage, permissionDenials tracking)
 *
 * Key patterns borrowed:
 *  1. One QueryEngine per conversation; state (messages, usage, file cache) persists
 *     across turns via submitMessage()
 *  2. Async generator: each submitMessage yields streaming events to the caller
 *  3. Abort controller per turn
 *  4. Session persisted after each turn
 *  5. Tool execution: parse tool_use blocks → call tool → append tool_result
 *  6. maxTurns guard to prevent runaway loops
 *  7. Provider-agnostic: supports Anthropic, DeepSeek, OpenAI via LLMProvider interface
 */

import chalk from 'chalk'
import type { Message, TokenUsage, CostRecord } from './types.js'
import type { Tools } from '../tools/Tool.js'
import { findToolByName } from '../tools/Tool.js'
import type { PermissionManager } from '../permissions/PermissionManager.js'
import type { HookRunner } from '../hooks/HookRunner.js'
import type { Session } from './types.js'
import { appendMessage, saveSession } from '../session/SessionStorage.js'
import { buildSystemContext } from '../context/SystemContext.js'
import { calculateCostUSD } from '../utils/cost.js'
import { logDebug, logError } from '../utils/logger.js'
import type { LLMProvider } from '../providers/types.js'
import { createProvider } from '../providers/index.js'

const DEFAULT_MAX_TURNS = 50

// ── Engine config ─────────────────────────────────────────────────────────────

export type QueryEngineConfig = {
  session: Session
  tools: Tools
  permissionManager: PermissionManager
  hookRunner?: HookRunner | undefined
  maxTurns?: number | undefined
  model?: string | undefined
  customSystemPrompt?: string | undefined
  appendSystemPrompt?: string | undefined
  /** Override provider (for testing). Defaults to createProvider() from env. */
  provider?: LLMProvider | undefined
}

// ── Streaming event types ─────────────────────────────────────────────────────

export type EngineEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'tool_start'; toolName: string; toolUseId: string }
  | { type: 'tool_end'; toolName: string; toolUseId: string; output: string; isError: boolean }
  | { type: 'turn_end'; usage: TokenUsage; costUSD: number }
  | { type: 'error'; message: string }

// ── QueryEngine ───────────────────────────────────────────────────────────────

export class QueryEngine {
  private config: QueryEngineConfig
  private provider: LLMProvider
  private abortController: AbortController
  private costRecords: CostRecord[] = []

  constructor(config: QueryEngineConfig) {
    this.config = config
    this.provider = config.provider ?? createProvider()
    this.abortController = new AbortController()
  }

  get session(): Session {
    return this.config.session
  }

  get providerName(): string {
    return this.provider.name
  }

  get totalCostUSD(): number {
    return this.costRecords.reduce((s, r) => s + r.costUSD, 0)
  }

  get costRecordsList(): CostRecord[] {
    return this.costRecords
  }

  abort(): void {
    this.abortController.abort()
    this.abortController = new AbortController()
  }

  /**
   * Submit a user message and run the agentic loop until the model stops
   * requesting tool calls. Yields EngineEvent objects for the REPL to display.
   */
  async *submitMessage(
    userInput: string,
    abortController?: AbortController,
  ): AsyncGenerator<EngineEvent> {
    const ctrl = abortController ?? this.abortController
    const { session, tools, permissionManager, hookRunner } = this.config
    const cwd = session.cwd
    const model = this.config.model ?? session.model

    // Fire SessionStart hook on first message
    if (session.messages.length === 0 && hookRunner) {
      await hookRunner.run('SessionStart', {
        event: 'SessionStart',
        session_id: session.id,
        cwd,
      })
    }

    // Append user message
    appendMessage(session, { role: 'user', content: userInput })

    // Build system prompt
    const { systemPrompt, userContext } = buildSystemContext(cwd, model)
    const finalSystem = this.config.customSystemPrompt
      ? [this.config.customSystemPrompt, this.config.appendSystemPrompt].filter(Boolean).join('\n\n')
      : [systemPrompt, userContext, this.config.appendSystemPrompt].filter(Boolean).join('\n\n')

    let turnCount = 0
    const maxTurns = this.config.maxTurns ?? DEFAULT_MAX_TURNS

    // ── Agentic loop ─────────────────────────────────────────────────────────
    while (turnCount < maxTurns) {
      if (ctrl.signal.aborted) {
        yield { type: 'error', message: 'Aborted' }
        return
      }

      turnCount++
      logDebug('provider_request', { provider: this.provider.name, model, turn: turnCount })

      const startTime = Date.now()
      let response

      try {
        response = await this.provider.chat(finalSystem, session.messages, tools, ctrl.signal)
      } catch (err: unknown) {
        const e = err as { name?: string; message?: string }
        if (e.name === 'AbortError') {
          yield { type: 'error', message: 'Request aborted' }
          return
        }
        yield { type: 'error', message: `API error (${this.provider.name}): ${e.message ?? err}` }
        logError(err)
        return
      }

      const durationMs = Date.now() - startTime

      // Track cost
      const usage: TokenUsage = {
        inputTokens: response.inputTokens,
        outputTokens: response.outputTokens,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
      }
      const costUSD = calculateCostUSD(model, usage)
      this.costRecords.push({ model, usage, costUSD, durationMs })

      // Emit text
      if (response.text) {
        yield { type: 'text_delta', text: response.text }
      }

      // Persist assistant message
      const assistantContent: Message['content'] = []
      if (response.text) assistantContent.push({ type: 'text', text: response.text })
      for (const tc of response.toolCalls) {
        assistantContent.push({ type: 'tool_use', id: tc.id, name: tc.name, input: tc.input })
      }
      appendMessage(session, { role: 'assistant', content: assistantContent })

      // Done if no tool calls
      if (response.toolCalls.length === 0 || response.stopReason === 'end_turn') {
        yield { type: 'turn_end', usage, costUSD }
        saveSession(session)
        return
      }

      // ── Execute tool calls ────────────────────────────────────────────────
      const toolResults: Array<{ toolCallId: string; content: string; isError?: boolean }> = []

      for (const tc of response.toolCalls) {
        yield { type: 'tool_start', toolName: tc.name, toolUseId: tc.id }

        if (hookRunner) {
          await hookRunner.run('PreToolCall', {
            event: 'PreToolCall',
            tool_name: tc.name,
            tool_input: tc.input,
            session_id: session.id,
            cwd,
          })
        }

        const tool = findToolByName(tools, tc.name)
        let output: string
        let isError = false

        if (!tool) {
          output = `Error: Unknown tool "${tc.name}"`
          isError = true
        } else {
          const parsed = tool.inputSchema.safeParse(tc.input)
          if (!parsed.success) {
            output = `Error: Invalid input for ${tc.name}: ${parsed.error.message}`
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
              output = `Error executing ${tc.name}: ${err}`
              isError = true
            }
          }
        }

        if (hookRunner) {
          await hookRunner.run(isError ? 'OnError' : 'PostToolCall', {
            event: isError ? 'OnError' : 'PostToolCall',
            tool_name: tc.name,
            tool_input: tc.input,
            tool_output: output,
            session_id: session.id,
            cwd,
          })
        }

        yield { type: 'tool_end', toolName: tc.name, toolUseId: tc.id, output, isError }
        toolResults.push({ toolCallId: tc.id, content: output, isError })
      }

      // Append tool results (provider-specific format)
      appendMessage(session, this.provider.buildToolResultMessage(toolResults))

      yield { type: 'turn_end', usage, costUSD }
    }

    yield {
      type: 'error',
      message: `Max turns (${maxTurns}) reached. Start a new message to continue.`,
    }
    saveSession(session)
  }
}
