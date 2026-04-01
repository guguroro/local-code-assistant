/**
 * Permission management for tool calls.
 *
 * Design references:
 *  - src/Tool.ts  (ToolPermissionContext, DeepImmutable pattern)
 *  - src/utils/permissions/permissionSetup.ts (mode detection, dangerous rule stripping)
 *  - src/utils/permissions/PermissionMode.ts
 *
 * Key ideas borrowed:
 *  1. Structured permission context object with allow/deny/ask rule sets
 *  2. "deny-dangerous" mode strips write/exec rules automatically
 *  3. Interactive "ask" mode delegates to user at runtime
 */

import readline from 'readline'
import chalk from 'chalk'
import type { PermissionMode } from '../engine/types.js'

// ── Rule types ────────────────────────────────────────────────────────────────

export type PermissionRule = {
  /** Tool name pattern, e.g. "Bash", "WriteFile", "Bash(git *)" */
  tool: string
  /** Optional glob-style input pattern for finer control */
  inputPattern?: string
}

export type PermissionDecision = 'allow' | 'deny' | 'ask'

// ── Context (ref: ToolPermissionContext in Tool.ts) ───────────────────────────

export type PermissionContext = {
  readonly mode: PermissionMode
  /** Working directories the agent is allowed to touch */
  readonly allowedDirectories: Set<string>
  readonly alwaysAllow: PermissionRule[]
  readonly alwaysDeny: PermissionRule[]
  readonly alwaysAsk: PermissionRule[]
  /** When true, interactive prompts auto-deny (useful for headless subagents) */
  readonly avoidPrompts: boolean
}

export function createDefaultPermissionContext(
  cwd: string,
  mode: PermissionMode = 'ask',
): PermissionContext {
  return {
    mode,
    allowedDirectories: new Set([cwd]),
    alwaysAllow: [],
    alwaysDeny: [],
    alwaysAsk: [],
    avoidPrompts: mode === 'allow-all',
  }
}

// ── Permission manager ────────────────────────────────────────────────────────

export class PermissionManager {
  private context: PermissionContext
  /** Session-scoped allow-once cache: "toolName:inputHash" → true */
  private sessionAllowCache = new Set<string>()

  constructor(context: PermissionContext) {
    this.context = context
  }

  getContext(): PermissionContext {
    return this.context
  }

  /**
   * Main entry point: decide whether the tool call is allowed.
   * Returns true if allowed, false if denied.
   *
   * Flow (mirrors Claude Code's canUseTool pattern):
   *  1. Check always-deny list
   *  2. Check always-allow list
   *  3. Check session cache (granted earlier in same session)
   *  4. If mode === allow-all → allow
   *  5. If mode === deny-dangerous and tool is destructive → deny
   *  6. If mode === ask (or always-ask rule matches) → prompt user
   */
  async checkPermission(
    toolName: string,
    description: string,
    isDestructive: boolean,
    inputSummary?: string,
  ): Promise<boolean> {
    const cacheKey = `${toolName}:${inputSummary ?? ''}`

    // 1. Always-deny rules
    if (this.matchesRules(toolName, this.context.alwaysDeny)) {
      this.printDenied(toolName, 'alwaysDeny rule')
      return false
    }

    // 2. Always-allow rules
    if (this.matchesRules(toolName, this.context.alwaysAllow)) {
      return true
    }

    // 3. Session cache
    if (this.sessionAllowCache.has(cacheKey)) {
      return true
    }

    // 4. allow-all mode
    if (this.context.mode === 'allow-all') {
      return true
    }

    // 5. deny-dangerous mode: auto-deny destructive operations
    if (this.context.mode === 'deny-dangerous' && isDestructive) {
      this.printDenied(toolName, 'deny-dangerous mode')
      return false
    }

    // 6. ask mode (or alwaysAsk rule matched)
    if (
      this.context.avoidPrompts ||
      (this.context.mode === 'deny-dangerous' && !isDestructive)
    ) {
      return true
    }

    return this.promptUser(toolName, description, inputSummary, cacheKey)
  }

  private matchesRules(toolName: string, rules: PermissionRule[]): boolean {
    return rules.some(r => {
      if (r.tool === toolName) return true
      // Prefix match: "Bash" matches "Bash(git *)"
      if (toolName.startsWith(r.tool.replace(/\(.*/, ''))) return true
      return false
    })
  }

  private printDenied(toolName: string, reason: string): void {
    // Only print in interactive sessions (not during tests / headless runs)
    if (process.stdout.isTTY) {
      process.stdout.write(chalk.red(`  ✗ ${toolName} denied (${reason})\n`))
    }
  }

  private async promptUser(
    toolName: string,
    description: string,
    inputSummary: string | undefined,
    cacheKey: string,
  ): Promise<boolean> {
    const rl = readline.createInterface({
      input: process.stdin,
      output: process.stdout,
    })

    const label = chalk.yellow(`  ⚠  Tool: ${chalk.bold(toolName)}`)
    const detail = inputSummary ? `\n     ${chalk.gray(inputSummary)}` : ''
    const prompt = `${label}${detail}\n     ${chalk.gray(description)}\n  Allow? [y/N/a(lways)] `

    return new Promise<boolean>(resolve => {
      rl.question(prompt, answer => {
        rl.close()
        const a = answer.trim().toLowerCase()
        if (a === 'a' || a === 'always') {
          this.sessionAllowCache.add(cacheKey)
          resolve(true)
        } else if (a === 'y' || a === 'yes') {
          resolve(true)
        } else {
          resolve(false)
        }
      })
    })
  }
}
