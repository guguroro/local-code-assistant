/**
 * Hook type definitions.
 *
 * Design references:
 *  - src/schemas/hooks.ts (discriminatedUnion, matcher/hooks config model)
 *  - src/entrypoints/agentSdkTypes.ts (HookEvent names)
 *
 * Key patterns borrowed:
 *  1. Discriminated union on `type` for extensible hook kinds
 *  2. `matcher` + `if` pattern for filtering before spawn
 *  3. `once` flag — hook removes itself after first run
 *  4. `async` flag — hook runs in background without blocking the model
 *  5. `asyncRewake` — async hook can wake the model on exit code 2
 */

// ── Hook event names ──────────────────────────────────────────────────────────

export const HOOK_EVENTS = [
  'PreToolCall',    // Before any tool is executed
  'PostToolCall',   // After any tool completes
  'SessionStart',   // When a new session begins
  'SessionEnd',     // When the session terminates
  'OnError',        // When a tool errors
] as const

export type HookEvent = (typeof HOOK_EVENTS)[number]

// ── Hook payload passed to each hook ─────────────────────────────────────────

export type HookPayload = {
  event: HookEvent
  tool_name?: string
  tool_input?: Record<string, unknown>
  tool_output?: string
  session_id: string
  cwd: string
}

// ── Individual hook types (ref: schemas/hooks.ts discriminatedUnion) ──────────

export type CommandHook = {
  type: 'command'
  command: string
  /** Permission-rule-style filter, e.g. "Bash(git *)" — evaluated before spawn */
  if?: string
  timeout?: number
  statusMessage?: string
  /** Run once and self-remove after first execution */
  once?: boolean
  /** Run in background without blocking the model */
  async?: boolean
  /**
   * Run in background; on exit code 2, inject an error into the conversation
   * (ref: schemas/hooks.ts asyncRewake)
   */
  asyncRewake?: boolean
}

export type HttpHook = {
  type: 'http'
  url: string
  /** Filter before HTTP call */
  if?: string
  timeout?: number
  headers?: Record<string, string>
  /** Env var names whose values may be interpolated in header values */
  allowedEnvVars?: string[]
  statusMessage?: string
  once?: boolean
}

export type HookCommand = CommandHook | HttpHook

// ── Matcher + hooks pair (ref: schemas/hooks.ts HookMatcherSchema) ────────────

export type HookMatcher = {
  /** Tool name or pattern to match (e.g. "WriteFile", "Bash") */
  matcher?: string
  hooks: HookCommand[]
}

// ── Full hooks config (ref: schemas/hooks.ts HooksSchema) ────────────────────

export type HooksConfig = Partial<Record<HookEvent, HookMatcher[]>>
