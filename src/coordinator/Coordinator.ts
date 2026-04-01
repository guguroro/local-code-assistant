/**
 * Coordinator — multi-agent task decomposition and parallel execution.
 *
 * Design references:
 *  - src/coordinator/coordinatorMode.ts
 *    (getCoordinatorSystemPrompt, getCoordinatorUserContext, isCoordinatorMode)
 *
 * Key patterns borrowed from Claude Code:
 *  1. Coordinator role: receives a high-level task, decomposes into sub-tasks
 *     Ref: coordinatorMode.ts getCoordinatorSystemPrompt — four-phase workflow
 *     (Research → Synthesis → Implementation → Verification)
 *  2. System prompt drives decomposition logic (no hardcoded planner algorithm)
 *     Ref: coordinatorMode.ts "decomposes tasks in prompt, not code"
 *  3. Parallel execution: sub-tasks with no shared state are run concurrently
 *     Ref: coordinatorMode.ts "read-only tasks can be parallelized"
 *  4. Worker prompt rules: must be fully self-contained, no "based on your findings"
 *     Ref: coordinatorMode.ts worker prompt rules
 *  5. Context injection: coordinator is told available worker tools + resources
 *     Ref: getCoordinatorUserContext()
 *
 * Architecture decision:
 *  - Coordinator IS a modified QueryEngine run (same agentic loop)
 *  - It gets a special system prompt + AgentTool in its tool set
 *  - The model itself decides how to decompose and when to run agents in parallel
 *  - True parallelism: when model calls SpawnAgent multiple times in one turn,
 *    we execute them concurrently (Promise.all) — see QueryEngine parallel tool execution
 *
 * Activation: --coordinator flag or COORDINATOR_MODE=true env var
 */

import chalk from 'chalk'
import { AgentTool } from '../tools/AgentTool.js'
import { ReadFileTool } from '../tools/ReadFileTool.js'
import { WriteFileTool } from '../tools/WriteFileTool.js'
import { StrReplaceTool } from '../tools/StrReplaceTool.js'
import { BashTool } from '../tools/BashTool.js'
import { GlobTool } from '../tools/GlobTool.js'
import { GrepTool } from '../tools/GrepTool.js'
import { GitTool } from '../tools/GitTool.js'
import { WebFetchTool } from '../tools/WebFetchTool.js'
import type { Tools } from '../tools/Tool.js'

// ── Mode detection (ref: coordinatorMode.ts isCoordinatorMode) ───────────────

export function isCoordinatorMode(): boolean {
  return (
    process.env['COORDINATOR_MODE'] === 'true' ||
    process.env['COORDINATOR_MODE'] === '1'
  )
}

// ── Coordinator tool set ──────────────────────────────────────────────────────

/**
 * Tools available to the coordinator.
 * The coordinator primarily orchestrates via SpawnAgent, but also gets
 * full direct access to investigate and synthesize results.
 * Ref: coordinatorMode.ts — coordinator has Agent + direct tools
 */
export const COORDINATOR_TOOLS: Tools = [
  AgentTool,
  ReadFileTool,
  WriteFileTool,
  StrReplaceTool,
  BashTool,
  GlobTool,
  GrepTool,
  GitTool,
  WebFetchTool,
]

// ── System prompt (ref: coordinatorMode.ts getCoordinatorSystemPrompt) ────────

/**
 * Coordinator system prompt.
 *
 * Closely mirrors Claude Code's coordinator prompt which defines:
 *  - Role and responsibilities
 *  - Four-phase workflow (Research → Synthesis → Implementation → Verification)
 *  - Parallel vs serial execution rules
 *  - How to write good worker prompts
 */
export function getCoordinatorSystemPrompt(): string {
  return `You are an expert software engineering coordinator.
Your role is to decompose complex tasks and orchestrate specialized sub-agents to complete them efficiently.

## Core responsibilities
1. **Analyze** the task to identify what needs to be done
2. **Decompose** into concrete sub-tasks that can be independently executed
3. **Execute** sub-tasks using SpawnAgent, maximizing parallelism
4. **Synthesize** results into a coherent final answer or output
5. **Verify** the work is complete and correct

## Available capabilities
- SpawnAgent: spawn an isolated sub-agent with a specific task (your primary tool)
- Direct tools: ReadFile, WriteFile, Bash, Glob, Grep (for your own investigation/synthesis)

## Four-phase workflow
### Phase 1: Research
Use your direct tools OR spawn read-only agents to gather information in parallel.
Multiple ReadFile/Glob/Grep operations can run concurrently.

### Phase 2: Synthesis
YOU (the coordinator) analyze all gathered information.
Form a concrete plan. Write it out before Phase 3.

### Phase 3: Implementation
Spawn worker agents for specific implementation tasks.
Rule: tasks touching the SAME FILE must run serially.
Rule: tasks touching DIFFERENT FILES can run in parallel.

### Phase 4: Verification
Verify the work. Run tests if available. Check for errors.

## How to spawn agents in parallel
Call SpawnAgent multiple times in a SINGLE response turn.
The system will execute them concurrently and return all results.
Example: Spawn 3 agents at once to work on 3 different files simultaneously.

## Worker prompt rules (CRITICAL)
Each agent prompt MUST be fully self-contained:
✓ Include all context the agent needs (file paths, relevant findings)
✓ Specify exactly what the agent should do
✓ Specify what output format you expect
✗ NEVER write "based on your previous findings" — the agent has no history
✗ NEVER reference something you found in another agent's result without restating it
✗ NEVER write vague prompts like "implement the feature" without specifics

## When to use SpawnAgent vs direct tools
Use SpawnAgent when:
- Task is substantial enough to warrant its own focus (>3 operations)
- Task is independent of other concurrent work
- Task requires deep investigation in a specific area

Use direct tools when:
- Quick lookup (single file read, single command)
- Synthesizing results that you already have
- Verification that needs your full context

## Progress reporting
After completing each phase, briefly summarize what was done.
At the end, provide a complete summary of all changes made.`
}

// ── User context injection (ref: coordinatorMode.ts getCoordinatorUserContext) ──

/**
 * Additional context injected as a user message at session start.
 * Tells the coordinator about available resources.
 */
export function getCoordinatorUserContext(cwd: string): string {
  return [
    `You are operating in Coordinator mode for project at: ${cwd}`,
    '',
    'Worker agents have access to: ReadFile, WriteFile, Bash, Glob, Grep',
    'Worker agent limits: max 15 turns per agent, max 2 nesting depth',
    '',
    'Begin by analyzing the task. Then proceed through the four phases systematically.',
  ].join('\n')
}

// ── Banner ────────────────────────────────────────────────────────────────────

export function printCoordinatorBanner(): void {
  console.log(chalk.magenta.bold('  ◈ COORDINATOR MODE'))
  console.log(chalk.gray('    Multi-agent task decomposition + parallel execution'))
  console.log(chalk.gray('    The model will orchestrate sub-agents automatically'))
  console.log()
}
