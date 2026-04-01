/**
 * AgentTool — allows the model to spawn isolated sub-agent instances.
 *
 * Design references:
 *  - src/tools/AgentTool/AgentTool.tsx    (call() method, sub-agent lifecycle)
 *  - src/tools/AgentTool/forkSubagent.ts  (buildForkedMessages, context inheritance)
 *  - src/tools/AgentTool/runAgent.ts      (runAgent loop)
 *
 * Key patterns borrowed:
 *  1. Sub-agent gets its OWN isolated QueryEngine instance (own session, own abort controller)
 *     Ref: AgentTool.tsx "creates a new isolated QueryEngine"
 *  2. Tool scope: the caller specifies which tools the sub-agent may use
 *     Ref: AgentTool.tsx assembleToolPool + permissionMode filtering
 *  3. Depth limit: sub-agents cannot spawn further sub-agents beyond MAX_DEPTH
 *     Ref: AgentTool.tsx isForkSubagentEnabled() + "prohibit nested agents" in forkSubagent.ts
 *  4. Structured result: sub-agent output is returned as a text block to the parent
 *     Ref: runAgent.ts result aggregation
 *  5. allow-all permission in sub-agents: they run headless, can't prompt users
 *     Ref: AgentTool.tsx shouldAvoidPermissionPrompts
 *
 * The model calls this tool with:
 *   { prompt, tools?, max_turns?, description? }
 *
 * Example:
 *   {
 *     "prompt": "Read all .ts files in src/ and list every exported function name",
 *     "tools": ["ReadFile", "Glob", "Grep"],
 *     "max_turns": 8
 *   }
 */

import { z } from 'zod'
import chalk from 'chalk'
import type { Tool, ToolCallOptions } from './Tool.js'
import type { ToolResult } from '../engine/types.js'
import { ReadFileTool } from './ReadFileTool.js'
import { WriteFileTool } from './WriteFileTool.js'
import { BashTool } from './BashTool.js'
import { GlobTool } from './GlobTool.js'
import { GrepTool } from './GrepTool.js'
import type { Tools } from './Tool.js'

// ── Constants ─────────────────────────────────────────────────────────────────

/** Max recursion depth (parent can spawn children, children cannot spawn grandchildren) */
const MAX_AGENT_DEPTH = parseInt(process.env['MAX_AGENT_DEPTH'] ?? '2', 10)

/** Current nesting depth (module-level, reset per top-level call) */
let currentDepth = 0

const ALL_TOOLS: Tools = [ReadFileTool, WriteFileTool, BashTool, GlobTool, GrepTool]

const TOOL_NAME_MAP: Record<string, Tool> = Object.fromEntries(
  ALL_TOOLS.map(t => [t.name.toLowerCase(), t]),
)

// ── Schema ────────────────────────────────────────────────────────────────────

const InputSchema = z.object({
  prompt: z
    .string()
    .describe('The task for the sub-agent to complete. Must be fully self-contained — '
      + 'include all context the agent needs, do not reference "your previous findings".'),
  tools: z
    .array(z.string())
    .optional()
    .describe('List of tool names the sub-agent may use. '
      + 'Allowed values: ReadFile, WriteFile, Bash, Glob, Grep. '
      + 'Defaults to all tools except WriteFile and Bash (read-only subset).'),
  max_turns: z
    .number()
    .optional()
    .describe('Maximum agent turns (default 15, max 30).'),
  description: z
    .string()
    .optional()
    .describe('One-line description of this sub-task for progress display.'),
})

type Input = z.infer<typeof InputSchema>

// ── AgentTool ─────────────────────────────────────────────────────────────────

export const AgentTool: Tool<typeof InputSchema> = {
  name: 'SpawnAgent',
  aliases: ['Agent', 'spawn_agent', 'subagent'],
  searchHint: 'spawn sub-agent delegate task parallel agent',
  inputSchema: InputSchema,
  maxResultSizeChars: 20_000,

  description: (input: Input) =>
    input.description ?? input.prompt?.slice(0, 60) ?? 'Spawn a sub-agent for a delegated task',

  isReadOnly: () => false,
  isDestructive: () => false,

  async call(input: Input, options: ToolCallOptions): Promise<ToolResult> {
    // ── Depth guard (ref: AgentTool.tsx recursion check) ─────────────────────
    if (currentDepth >= MAX_AGENT_DEPTH) {
      return {
        output: `Error: Maximum agent nesting depth (${MAX_AGENT_DEPTH}) reached. `
          + 'Sub-agents cannot spawn further sub-agents.',
        isError: true,
      }
    }

    const label = input.description ?? `sub-agent: ${input.prompt.slice(0, 40)}…`
    process.stdout.write(chalk.magenta(`\n  ▸ Spawning ${label}\n`))

    // ── Resolve tool set (ref: assembleToolPool in AgentTool.tsx) ────────────
    let agentTools: Tools
    if (input.tools && input.tools.length > 0) {
      agentTools = input.tools
        .map(name => TOOL_NAME_MAP[name.toLowerCase()])
        .filter((t): t is Tool => t !== undefined)
      if (agentTools.length === 0) {
        return { output: `Error: No valid tools specified. Valid names: ${Object.keys(TOOL_NAME_MAP).join(', ')}`, isError: true }
      }
    } else {
      // Default: read-only subset (ref: forkSubagent.ts FORK_AGENT read-only default)
      agentTools = [ReadFileTool, GlobTool, GrepTool]
    }

    const maxTurns = Math.min(input.max_turns ?? 15, 30)

    // ── Create isolated sub-agent (ref: AgentTool.tsx runAgent() call) ───────
    // Lazy import to avoid circular dependency
    const { QueryEngine } = await import('../engine/QueryEngine.js')
    const { createSession } = await import('../session/SessionStorage.js')
    const { PermissionManager, createDefaultPermissionContext } = await import('../permissions/PermissionManager.js')
    const { createProvider } = await import('../providers/index.js')

    // Sub-agents always use allow-all mode — they run headless and cannot prompt
    // Ref: AgentTool.tsx shouldAvoidPermissionPrompts
    const subPermCtx = createDefaultPermissionContext(options.cwd, 'allow-all')
    const subPermManager = new PermissionManager(subPermCtx)

    // Isolated session — not saved to disk (ephemeral sub-agent)
    // Ref: AgentTool.tsx "in-process teammate" — separate state, shared provider
    const subSession = createSession(options.cwd, process.env['ASSISTANT_MODEL'] ?? 'deepseek-chat')
    subSession.title = label

    const subEngine = new QueryEngine({
      session: subSession,
      tools: agentTools,
      permissionManager: subPermManager,
      maxTurns,
      provider: createProvider(),
      // Inject sub-agent instructions into system prompt
      // Ref: forkSubagent.ts buildChildMessage boilerplate
      appendSystemPrompt: buildSubAgentSystemAddendum(agentTools, maxTurns),
    })

    // ── Run sub-agent (ref: runAgent.ts main loop) ────────────────────────────
    currentDepth++
    const outputParts: string[] = []
    let hasError = false

    try {
      for await (const event of subEngine.submitMessage(input.prompt)) {
        switch (event.type) {
          case 'text_delta':
            outputParts.push(event.text)
            process.stdout.write(chalk.gray(event.text))
            break
          case 'tool_start':
            process.stdout.write(chalk.gray(`\n    ⚙ ${event.toolName}...`))
            break
          case 'tool_end':
            process.stdout.write(chalk.gray(' ✓\n'))
            break
          case 'error':
            outputParts.push(`\nError: ${event.message}`)
            hasError = true
            break
          case 'turn_end':
            break
        }
      }
    } finally {
      currentDepth--
    }

    const result = outputParts.join('').trim()
    process.stdout.write(chalk.magenta(`\n  ✓ ${label} complete\n`))

    if (!result) {
      return { output: 'Sub-agent completed with no output.', isError: false }
    }

    return {
      output: `[Sub-agent result for: ${label}]\n\n${result}`,
      isError: hasError,
    }
  },
}

// ── Sub-agent system prompt addendum ─────────────────────────────────────────

/**
 * Injected into sub-agent system prompt.
 * Ref: forkSubagent.ts buildChildMessage — boilerplate constraints.
 */
function buildSubAgentSystemAddendum(tools: Tools, maxTurns: number): string {
  return [
    '',
    '## Sub-agent instructions',
    `You are a focused sub-agent with a specific task. You have ${maxTurns} turns maximum.`,
    `Available tools: ${tools.map(t => t.name).join(', ')}`,
    'Rules:',
    '- Complete ONLY the task given. Do not go beyond scope.',
    '- Do NOT spawn further sub-agents.',
    '- Be concise but complete in your final answer.',
    '- If you cannot complete the task, explain why clearly.',
  ].join('\n')
}
