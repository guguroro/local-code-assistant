/**
 * AutoApprove — regex/prefix-based permission rules loaded from config.
 *
 * Design references:
 *  - src/utils/permissions/PermissionRule.ts  (behavior: allow|deny|ask, ruleContent)
 *  - src/utils/permissions/permissions.ts     (getRuleByContentsForTool,
 *                                              isAutoModeAllowlistedTool, fastPath logic)
 *  - src/tools/WebFetchTool/preapproved.ts    (PREAPPROVED_HOSTS concept)
 *  - src/tools/BashTool/bashPermissions.ts    (filterRulesByContentsMatchingInput)
 *
 * Key patterns borrowed:
 *  1. Layered rules: deny-rules checked first, then allow-rules, then default
 *     (ref: permissions.ts — deny always beats allow)
 *  2. Pattern types: regex string or plain prefix (ref: ruleContent matching)
 *  3. Per-tool scoping: rules can be restricted to specific tool names
 *  4. Config file: .assistant-rules.json in project root (ref: .claude/settings.json)
 *
 * Config schema (.assistant-rules.json):
 *   {
 *     "allow": [
 *       { "pattern": "git diff.*",    "tool": "Bash" },
 *       { "pattern": "npm test",      "tool": "Bash" },
 *       { "pattern": "src/**",        "tool": "ReadFile" }
 *     ],
 *     "deny": [
 *       { "pattern": "rm -rf",        "tool": "Bash" },
 *       { "pattern": "/etc/.*",       "tool": "ReadFile" }
 *     ]
 *   }
 */

import { existsSync, readFileSync } from 'fs'
import { resolve } from 'path'
import chalk from 'chalk'

// ── Types ─────────────────────────────────────────────────────────────────────

export type RuleEntry = {
  /** Regex or plain substring to match against the operation description */
  pattern: string
  /** Optional: restrict to a specific tool name. Omit for any tool. */
  tool?: string
  /** Human-readable comment (not used in matching) */
  comment?: string
}

export type AutoApproveConfig = {
  allow?: RuleEntry[]
  deny?: RuleEntry[]
}

export type RuleDecision = 'allow' | 'deny' | null

// ── AutoApprove engine ────────────────────────────────────────────────────────

export class AutoApprove {
  private allowRules: Array<{ regex: RegExp; tool?: string }>
  private denyRules: Array<{ regex: RegExp; tool?: string }>

  constructor(config: AutoApproveConfig) {
    this.denyRules = (config.deny ?? []).map(r => ({
      regex: toRegex(r.pattern),
      ...(r.tool !== undefined && { tool: r.tool }),
    }))
    this.allowRules = (config.allow ?? []).map(r => ({
      regex: toRegex(r.pattern),
      ...(r.tool !== undefined && { tool: r.tool }),
    }))
  }

  /**
   * Evaluate rules for a given operation.
   *
   * Ref: permissions.ts deny-first ordering:
   *   1. Deny rules fire first (safety over convenience)
   *   2. Allow rules checked second
   *   3. null = no rule matched, fall through to default permission logic
   */
  evaluate(toolName: string, description: string): RuleDecision {
    const input = description.toLowerCase()

    // ── Deny first (ref: permissions.ts deny beats allow) ────────────────────
    for (const rule of this.denyRules) {
      if (rule.tool && !namesMatch(rule.tool, toolName)) continue
      if (rule.regex.test(input)) return 'deny'
    }

    // ── Allow rules ──────────────────────────────────────────────────────────
    for (const rule of this.allowRules) {
      if (rule.tool && !namesMatch(rule.tool, toolName)) continue
      if (rule.regex.test(input)) return 'allow'
    }

    return null // no rule matched
  }

  get ruleCount(): { allow: number; deny: number } {
    return { allow: this.allowRules.length, deny: this.denyRules.length }
  }
}

// ── Load from file ────────────────────────────────────────────────────────────

/**
 * Load .assistant-rules.json from the project CWD.
 * Ref: settings.json loading pattern in Claude Code.
 */
export function loadAutoApproveConfig(cwd: string): AutoApproveConfig | null {
  const path = resolve(cwd, '.assistant-rules.json')
  if (!existsSync(path)) return null

  try {
    const raw = readFileSync(path, 'utf-8')
    const config = JSON.parse(raw) as AutoApproveConfig
    console.log(
      chalk.gray(
        `  Rules: ${path} (${config.allow?.length ?? 0} allow, ${config.deny?.length ?? 0} deny)`,
      ),
    )
    return config
  } catch (err) {
    console.warn(chalk.yellow(`  Warning: Failed to parse .assistant-rules.json: ${err}`))
    return null
  }
}

// ── Module-level singleton ────────────────────────────────────────────────────

let _instance: AutoApprove | null = null

export function initAutoApprove(config: AutoApproveConfig): AutoApprove {
  _instance = new AutoApprove(config)
  return _instance
}

export function getAutoApprove(): AutoApprove | null {
  return _instance
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function toRegex(pattern: string): RegExp {
  // If already looks like a regex (starts/ends with /), parse it
  if (pattern.startsWith('/') && pattern.includes('/', 1)) {
    const end = pattern.lastIndexOf('/')
    try {
      return new RegExp(pattern.slice(1, end), pattern.slice(end + 1))
    } catch {
      // Fall through to glob-like conversion
    }
  }

  // Convert glob-like wildcards to regex
  // * → .* (but not ** which we treat same as *)
  // ? → .
  const escaped = pattern
    .replace(/[.+^${}()|[\]\\]/g, '\\$&')
    .replace(/\\\*/g, '.*')
    .replace(/\\\?/g, '.')
  return new RegExp(escaped, 'i')
}

function namesMatch(ruleToolName: string, actualToolName: string): boolean {
  return ruleToolName.toLowerCase() === actualToolName.toLowerCase()
}
