/**
 * Permission management for tool calls.
 *
 * Design references:
 *  - src/Tool.ts  (ToolPermissionContext, DeepImmutable pattern)
 *  - src/utils/permissions/permissionSetup.ts (mode detection, dangerous rule stripping)
 *  - src/utils/permissions/permissions.ts     (deny-first, fastPath logic,
 *                                              isAutoModeAllowlistedTool)
 *  - src/utils/permissions/PermissionRule.ts  (behavior: allow|deny|ask, ruleContent)
 *
 * Key ideas borrowed:
 *  1. Structured permission context object with allow/deny/ask rule sets
 *  2. "deny-dangerous" mode strips write/exec rules automatically
 *  3. Interactive "ask" mode delegates to user at runtime
 *  4. [NEW] AutoApprove integration: config-file rules checked before prompting
 *     (ref: permissions.ts getRuleByContentsForTool + filterRulesByContentsMatchingInput)
 *  5. [NEW] checkPermission now accepts a structured object with riskLevel
 *     (ref: bashPermissions.ts risk-level-aware prompt generation)
 */

import readline from 'readline'
import chalk from 'chalk'
import type { PermissionMode } from '../engine/types.js'
import type { AutoApprove } from './AutoApprove.js'

// ── Rule types ────────────────────────────────────────────────────────────────

export type PermissionRule = {
  /** Tool name pattern, e.g. "Bash", "WriteFile", "Bash(git *)" */
  tool: string
  /** Optional glob-style input pattern for finer control */
  inputPattern?: string
}

export type PermissionDecision = 'allow' | 'deny' | 'ask'

// ── Permission request (new structured form) ──────────────────────────────────

export type PermissionRequest = {
  toolName: string
  description: string
  isDestructive: boolean
  isReadOnly: boolean
  /** From BashTool pre-analysis (ref: bashPermissions.ts RiskLevel) */
  riskLevel?: 'low' | 'medium' | 'high' | 'critical'
}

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
  /** Optional AutoApprove config-file rules */
  private autoApprove: AutoApprove | null = null
  /**
   * Shared readline from the REPL — reuse instead of creating a second one.
   * Two concurrent readline interfaces on the same stdin cause double-echo.
   */
  private sharedRl: readline.Interface | null = null

  constructor(context: PermissionContext, autoApprove?: AutoApprove) {
    this.context = context
    this.autoApprove = autoApprove ?? null
  }

  /** Called by Repl.ts once after the main rl is created. */
  setReadline(rl: readline.Interface): void {
    this.sharedRl = rl
  }

  getContext(): PermissionContext {
    return this.context
  }

  setAutoApprove(aa: AutoApprove): void {
    this.autoApprove = aa
  }

  /**
   * Main entry point: decide whether the tool call is allowed.
   * Returns null if allowed, or a denial message string if denied.
   *
   * Flow (mirrors Claude Code's canUseTool pattern):
   *  1. Check always-deny list
   *  2. Check always-allow list
   *  3. Check session cache (granted earlier in same session)
   *  4. Check AutoApprove config-file rules (deny first, then allow)
   *     (ref: permissions.ts deny-first ordering)
   *  5. If mode === allow-all → allow
   *  6. If mode === deny-dangerous and tool is destructive → deny
   *  7. If mode === ask (or always-ask rule matches) → prompt user
   */
  async checkPermission(req: PermissionRequest): Promise<string | null> {
    const { toolName, description, isDestructive, isReadOnly, riskLevel } = req
    const cacheKey = `${toolName}:${description.slice(0, 80)}`

    // 1. Always-deny rules
    if (this.matchesRules(toolName, this.context.alwaysDeny)) {
      this.printDenied(toolName, 'alwaysDeny rule')
      return `Permission denied: ${toolName} matches alwaysDeny rule`
    }

    // 2. Always-allow rules
    if (this.matchesRules(toolName, this.context.alwaysAllow)) {
      return null
    }

    // 3. Session cache
    if (this.sessionAllowCache.has(cacheKey)) {
      return null
    }

    // 4. AutoApprove config-file rules (ref: permissions.ts deny-first)
    if (this.autoApprove) {
      const decision = this.autoApprove.evaluate(toolName, description)
      if (decision === 'deny') {
        this.printDenied(toolName, '.assistant-rules.json deny rule')
        return `Permission denied: matched a deny rule in .assistant-rules.json`
      }
      if (decision === 'allow') {
        return null // fast-path allow
      }
    }

    // 5. allow-all mode
    if (this.context.mode === 'allow-all') {
      return null
    }

    // 6. deny-dangerous mode
    if (this.context.mode === 'deny-dangerous' && isDestructive) {
      this.printDenied(toolName, 'deny-dangerous mode')
      return `Permission denied: ${toolName} is destructive (deny-dangerous mode)`
    }

    // 7. Headless / non-TTY: auto-allow non-destructive, auto-deny destructive
    if (this.context.avoidPrompts || !process.stdin.isTTY) {
      if (isDestructive || riskLevel === 'critical') {
        return `Permission denied: cannot prompt in non-interactive session`
      }
      return null
    }

    // 8. Read-only ops in ask mode → silently allow (no prompt needed)
    if (isReadOnly && !isDestructive && (this.context.mode === 'ask' || this.context.mode === 'deny-dangerous')) {
      return null
    }

    // 9. Ask user
    const allowed = await this.promptUser(toolName, description, riskLevel, cacheKey)
    return allowed ? null : `Permission denied by user`
  }

  private matchesRules(toolName: string, rules: PermissionRule[]): boolean {
    return rules.some(r => {
      if (r.tool === toolName) return true
      if (toolName.startsWith(r.tool.replace(/\(.*/, ''))) return true
      return false
    })
  }

  private printDenied(toolName: string, reason: string): void {
    if (process.stdout.isTTY) {
      process.stdout.write(chalk.red(`  ✗ ${toolName} denied (${reason})\n`))
    }
  }

  private async promptUser(
    toolName: string,
    description: string,
    riskLevel: 'low' | 'medium' | 'high' | 'critical' | undefined,
    cacheKey: string,
  ): Promise<boolean> {
    // Risk-level colour coding (ref: bashPermissions.ts color-coded prompts)
    const riskColour = riskLevel === 'critical' ? chalk.red
      : riskLevel === 'high' ? chalk.yellow
      : riskLevel === 'medium' ? chalk.hex('#FFA500')
      : chalk.white

    const riskBadge = riskLevel && riskLevel !== 'low'
      ? ` ${riskColour(`[${riskLevel.toUpperCase()}]`)}`
      : ''

    const label = chalk.yellow(`  ⚠  Tool: ${chalk.bold(toolName)}${riskBadge}`)
    const detail = description ? `\n     ${chalk.gray(description.slice(0, 200))}` : ''
    const prompt = `${label}${detail}\n  Allow? [y/N/a(lways)] `

    // Reuse the REPL's readline to avoid a second interface on the same stdin
    // (two concurrent readline instances cause every keystroke to be echoed twice)
    const rl = this.sharedRl

    if (rl) {
      return new Promise<boolean>(resolve => {
        rl.question(prompt, answer => {
          // DO NOT close sharedRl — it belongs to the REPL main loop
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

    // Fallback: no shared rl available (e.g. sub-agent headless context)
    // Create a temporary one — acceptable here since the REPL rl won't be active
    const tmpRl = readline.createInterface({ input: process.stdin, output: process.stdout })
    return new Promise<boolean>(resolve => {
      tmpRl.question(prompt, answer => {
        tmpRl.close()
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
