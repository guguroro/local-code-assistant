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
 *  8. [NEW] Auto-compaction: compactIfNeeded() before each API call
 *     (ref: autoCompact.ts autoCompactIfNeeded)
 *  9. [NEW] Memory injection: buildMemorySystemSection() added to system prompt
 *     (ref: memdir.ts loadMemoryPrompt)
 * 10. [NEW] Parallel tool execution: SpawnAgent calls in one turn run concurrently
 *     (ref: AgentTool.tsx shouldRunAsync + coordinator parallel dispatch)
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
import { compactIfNeeded, estimateTokens } from '../compact/ContextCompactor.js'
import { buildMemorySystemSection } from '../memory/MemoryManager.js'

const DEFAULT_MAX_TURNS = 50

/**
 * Maximum characters kept per tool result before truncation.
 * Ref: Claude Code's applyToolResultBudget — prevents single large tool
 * outputs (e.g. a 200KB file read) from consuming the entire context window.
 */
const MAX_TOOL_RESULT_CHARS = 40_000

function truncateToolResult(content: string): string {
  if (content.length <= MAX_TOOL_RESULT_CHARS) return content
  const kept = content.slice(0, MAX_TOOL_RESULT_CHARS)
  const omitted = content.length - MAX_TOOL_RESULT_CHARS
  return `${kept}\n\n... [${omitted.toLocaleString()} chars truncated — use targeted reads for more]`
}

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
  /**
   * If true, SpawnAgent tool calls within one turn run in parallel (Promise.all).
   * Ref: AgentTool.tsx parallel coordinator dispatch.
   * Default true when SpawnAgent is in the tool list.
   */
  parallelAgents?: boolean | undefined
  /**
   * If true, inject memory section from MEMORY.md into system prompt.
   * Ref: memdir.ts buildMemoryPrompt injection.
   */
  injectMemory?: boolean | undefined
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

  /** Estimated token count of current session messages */
  get estimatedTokens(): number {
    return estimateTokens(this.config.session.messages)
  }

  abort(): void {
    this.abortController.abort()
    this.abortController = new AbortController()
  }

  /**
   * Submit a user message and run the agentic loop until the model stops
   * requesting tool calls. Yields EngineEvent objects for the REPL to display.
   *
   * New in this version:
   *  - Auto-compact: compactIfNeeded() fires before each provider.chat() call
   *    (ref: autoCompact.ts autoCompactIfNeeded pattern)
   *  - Memory injection: MEMORY.md section injected into system prompt
   *    (ref: memdir.ts loadMemoryPrompt)
   *  - Parallel agent dispatch: SpawnAgent calls in one turn run concurrently
   *    (ref: AgentTool.tsx coordinator parallel dispatch)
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

    // ── Build system prompt (with optional memory injection) ─────────────────
    // Ref: memdir.ts loadMemoryPrompt → injected by context.ts
    const { systemPrompt, userContext } = buildSystemContext(cwd, model)
    const memorySection = (this.config.injectMemory !== false)
      ? buildMemorySystemSection(cwd)
      : null
    const finalSystem = this.config.customSystemPrompt
      ? [this.config.customSystemPrompt, memorySection, this.config.appendSystemPrompt].filter(Boolean).join('\n\n')
      : [systemPrompt, userContext, memorySection, this.config.appendSystemPrompt].filter(Boolean).join('\n\n')

    // Detect if we have SpawnAgent in our tool list (enables parallel dispatch)
    const hasAgentTool = tools.some(t => t.name === 'SpawnAgent' || t.aliases?.includes('SpawnAgent'))
    const runParallel = (this.config.parallelAgents ?? hasAgentTool)

    let turnCount = 0
    const maxTurns = this.config.maxTurns ?? DEFAULT_MAX_TURNS

    // ── Agentic loop ─────────────────────────────────────────────────────────
    while (turnCount < maxTurns) {
      if (ctrl.signal.aborted) {
        yield { type: 'error', message: 'Aborted' }
        return
      }

      // ── Auto-compact before API call (ref: autoCompact.ts) ───────────────
      // Only compact on turns after the first (first turn just added 1 message)
      if (turnCount > 0) {
        const compactResult = await compactIfNeeded(session.messages, this.provider, model)
        if (compactResult.compacted) {
          session.messages = compactResult.messages
        }
      }

      turnCount++
      logDebug('provider_request', { provider: this.provider.name, model, turn: turnCount })

      const startTime = Date.now()
      // ── Streaming text delta → EngineEvent bridge ─────────────────────────
      // Pass an onTextDelta callback so providers stream tokens in real time.
      // The REPL renders each delta immediately instead of waiting for the
      // full response — same pattern as Claude Code's streaming output.
      // We track whether we've already yielded the first delta to avoid a
      // duplicate yield at the end when we also emit response.text.
      let streamedText = ''
      const onTextDelta = (delta: string): void => {
        streamedText += delta
        // We can't yield inside a callback, so write directly to stdout.
        // The REPL's handleEvent will NOT receive a text_delta for streamed
        // content — we signal via a sentinel after the await instead.
        process.stdout.write(delta)
      }

      let response

      try {
        response = await this.provider.chat(finalSystem, session.messages, tools, ctrl.signal, onTextDelta)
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

      // Track cost (cache tokens populated by AnthropicProvider when PROMPT_CACHE=true)
      const usage: TokenUsage = {
        inputTokens: response.inputTokens,
        outputTokens: response.outputTokens,
        cacheReadTokens: response.cacheReadTokens ?? 0,
        cacheWriteTokens: response.cacheWriteTokens ?? 0,
      }
      const costUSD = calculateCostUSD(model, usage)
      this.costRecords.push({ model, usage, costUSD, durationMs })

      // Emit text — if streaming was active, tokens were written directly to
      // stdout by onTextDelta above and streamedText === response.text.
      // Only yield text_delta when no streaming occurred (non-TTY, sub-agent).
      if (response.text && streamedText.length === 0) {
        yield { type: 'text_delta', text: response.text }
      } else if (streamedText.length > 0) {
        // Streaming finished — emit a newline if needed so tool output starts
        // on a fresh line, then yield a sentinel for REPL post-processing.
        if (!streamedText.endsWith('\n')) process.stdout.write('\n')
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
      // If runParallel and all calls are SpawnAgent: execute concurrently
      // (ref: AgentTool.tsx coordinator parallel dispatch via Promise.all)
      const toolResults: Array<{ toolCallId: string; content: string; isError?: boolean }> = []

      const isAllAgentCalls = response.toolCalls.every(tc =>
        tc.name === 'SpawnAgent' || tc.name === 'Agent' || tc.name === 'spawn_agent',
      )

      if (runParallel && isAllAgentCalls && response.toolCalls.length > 1) {
        // ── Parallel SpawnAgent dispatch ─────────────────────────────────────
        // Emit tool_start events for all agents
        for (const tc of response.toolCalls) {
          yield { type: 'tool_start', toolName: tc.name, toolUseId: tc.id }
        }

        // Run all agents concurrently
        const parallelResults = await Promise.all(
          response.toolCalls.map(async tc => {
            const tool = findToolByName(tools, tc.name)
            if (!tool) return { toolCallId: tc.id, content: `Error: Unknown tool "${tc.name}"`, isError: true }

            const parsed = tool.inputSchema.safeParse(tc.input)
            if (!parsed.success) return { toolCallId: tc.id, content: `Error: Invalid input: ${parsed.error.message}`, isError: true }

            try {
              const result = await tool.call(parsed.data, { cwd, permissionManager, signal: ctrl.signal })
              return { toolCallId: tc.id, content: result.output, isError: result.isError ?? false }
            } catch (err) {
              return { toolCallId: tc.id, content: `Error: ${err}`, isError: true }
            }
          }),
        )

        for (let i = 0; i < parallelResults.length; i++) {
          const r = parallelResults[i]!
          const tc = response.toolCalls[i]!
          yield { type: 'tool_end', toolName: tc.name, toolUseId: tc.id, output: r.content, isError: r.isError ?? false }
          toolResults.push(r)
        }
      } else {
        // ── Serial tool execution (default path) ──────────────────────────────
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
      }

      // Append tool results — cap each result to avoid ballooning context.
      // Ref: Claude Code's applyToolResultBudget — large outputs are truncated
      // with a notice so the model knows there is more content it hasn't seen.
      const budgetedResults = toolResults.map(r => ({
        ...r,
        content: truncateToolResult(r.content),
      }))
      appendMessage(session, this.provider.buildToolResultMessage(budgetedResults))

      yield { type: 'turn_end', usage, costUSD }
    }

    yield {
      type: 'error',
      message: `Max turns (${maxTurns}) reached. Start a new message to continue.`,
    }
    saveSession(session)
  }
}
