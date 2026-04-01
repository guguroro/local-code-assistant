/**
 * Core types for the local code assistant engine.
 *
 * Design references:
 *  - src/Tool.ts (ToolUseContext, ToolPermissionContext, Tool<>, ToolResult<>)
 *  - src/types/message.ts
 *  - src/QueryEngine.ts (QueryEngineConfig)
 */

// ── Message types ─────────────────────────────────────────────────────────────

export type MessageRole = 'user' | 'assistant'

export type TextContent = { type: 'text'; text: string }

export type ToolUseContent = {
  type: 'tool_use'
  id: string
  name: string
  input: Record<string, unknown>
}

export type ToolResultContent = {
  type: 'tool_result'
  tool_use_id: string
  content: string
  is_error?: boolean
}

export type MessageContent = TextContent | ToolUseContent | ToolResultContent

export type Message = {
  role: MessageRole
  content: MessageContent[] | string
}

// ── Tool result ───────────────────────────────────────────────────────────────

export type ToolResult = {
  output: string
  isError?: boolean
  /** Optional structured data beyond the text output */
  metadata?: Record<string, unknown>
}

// ── Permission mode ───────────────────────────────────────────────────────────

/**
 * Ref: src/utils/permissions/PermissionMode.ts
 *
 * - ask          → prompt the user before each potentially dangerous operation
 * - allow-all    → never ask (headless / auto mode)
 * - deny-dangerous → silently block operations flagged as destructive
 */
export type PermissionMode = 'ask' | 'allow-all' | 'deny-dangerous'

// ── Session ───────────────────────────────────────────────────────────────────

export type Session = {
  id: string
  createdAt: string
  updatedAt: string
  title: string
  messages: Message[]
  cwd: string
  model: string
}

// ── Cost tracking ─────────────────────────────────────────────────────────────

export type TokenUsage = {
  inputTokens: number
  outputTokens: number
  cacheReadTokens: number
  cacheWriteTokens: number
}

export type CostRecord = {
  model: string
  usage: TokenUsage
  costUSD: number
  durationMs: number
}
