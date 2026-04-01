/**
 * HookRunner — executes hooks based on events and matchers.
 *
 * Design references:
 *  - src/schemas/hooks.ts (matcher filtering, if-condition evaluation)
 *  - src/utils/hooks/hookHelpers.ts (hook execution patterns)
 *  - src/utils/sessionStart.ts (SessionStart hook processing)
 *
 * Key patterns:
 *  1. Pre-spawn filtering via matcher + `if` field (avoids unnecessary spawns)
 *  2. `once` hooks auto-removed after first run
 *  3. `async` hooks fire-and-forget; `asyncRewake` injects errors on code 2
 *  4. Timeout per hook command
 */

import { execSync } from 'child_process'
import chalk from 'chalk'
import type {
  HookEvent,
  HookPayload,
  HooksConfig,
  HookMatcher,
  CommandHook,
  HttpHook,
} from './types.js'

export class HookRunner {
  private config: HooksConfig
  /** Tracks which once-hooks have fired: `event:index:hookIndex` */
  private firedOnce = new Set<string>()

  constructor(config: HooksConfig) {
    this.config = config
  }

  /** Run all hooks registered for the given event. */
  async run(event: HookEvent, payload: HookPayload): Promise<void> {
    const matchers = this.config[event]
    if (!matchers?.length) return

    for (let mIdx = 0; mIdx < matchers.length; mIdx++) {
      const matcher = matchers[mIdx]!
      if (!this.matcherApplies(matcher, payload)) continue

      for (let hIdx = 0; hIdx < matcher.hooks.length; hIdx++) {
        const hook = matcher.hooks[hIdx]!
        const onceKey = `${event}:${mIdx}:${hIdx}`

        if (hook.once && this.firedOnce.has(onceKey)) continue

        if (!this.ifConditionMatches(hook.if, payload)) continue

        if (hook.once) this.firedOnce.add(onceKey)

        await this.executeHook(hook, payload)
      }
    }
  }

  private matcherApplies(matcher: HookMatcher, payload: HookPayload): boolean {
    if (!matcher.matcher) return true
    if (!payload.tool_name) return false
    return (
      payload.tool_name === matcher.matcher ||
      payload.tool_name.startsWith(matcher.matcher)
    )
  }

  /**
   * Evaluate the `if` condition string.
   * Syntax: "ToolName(pattern)" — basic prefix+glob matching
   * Ref: schemas/hooks.ts IfConditionSchema description
   */
  private ifConditionMatches(
    condition: string | undefined,
    payload: HookPayload,
  ): boolean {
    if (!condition) return true
    if (!payload.tool_name) return false

    const match = condition.match(/^(\w+)(?:\((.+)\))?$/)
    if (!match) return false

    const [, toolName, pattern] = match
    if (toolName !== payload.tool_name) return false
    if (!pattern) return true

    // Simple glob-like pattern: "*" wildcard
    const input = JSON.stringify(payload.tool_input ?? {})
    const regex = new RegExp(
      '^' + pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$',
    )
    return regex.test(input)
  }

  private async executeHook(
    hook: CommandHook | HttpHook,
    payload: HookPayload,
  ): Promise<void> {
    if (hook.type === 'command') {
      await this.runCommandHook(hook, payload)
    } else if (hook.type === 'http') {
      await this.runHttpHook(hook, payload)
    }
  }

  private async runCommandHook(
    hook: CommandHook,
    payload: HookPayload,
  ): Promise<void> {
    const label = hook.statusMessage ?? `Hook: ${hook.command.slice(0, 40)}`

    const env = {
      ...process.env,
      HOOK_EVENT: payload.event,
      HOOK_TOOL_NAME: payload.tool_name ?? '',
      HOOK_SESSION_ID: payload.session_id,
      HOOK_CWD: payload.cwd,
      HOOK_PAYLOAD: JSON.stringify(payload),
    }

    const run = () => {
      try {
        execSync(hook.command, {
          cwd: payload.cwd,
          env,
          timeout: (hook.timeout ?? 30) * 1000,
          stdio: 'pipe',
        })
      } catch (err: unknown) {
        const e = err as { status?: number }
        if (hook.asyncRewake && e.status === 2) {
          console.error(
            chalk.red(`  ⚡ Hook rewake triggered (exit 2): ${hook.command}`),
          )
        } else if (!hook.async && !hook.asyncRewake) {
          console.warn(chalk.yellow(`  ⚠  Hook failed: ${hook.command}`))
        }
      }
    }

    if (hook.async || hook.asyncRewake) {
      // Fire-and-forget (ref: schemas/hooks.ts async flag)
      setImmediate(run)
    } else {
      process.stdout.write(chalk.gray(`  ↪ ${label}...`))
      run()
      process.stdout.write(chalk.gray(' done\n'))
    }
  }

  private async runHttpHook(
    hook: HttpHook,
    payload: HookPayload,
  ): Promise<void> {
    // Interpolate allowed env vars in headers (ref: schemas/hooks.ts allowedEnvVars)
    const resolvedHeaders: Record<string, string> = {}
    for (const [key, value] of Object.entries(hook.headers ?? {})) {
      let resolved = value
      for (const varName of hook.allowedEnvVars ?? []) {
        resolved = resolved.replace(
          new RegExp(`\\$\\{?${varName}\\}?`, 'g'),
          process.env[varName] ?? '',
        )
      }
      resolvedHeaders[key] = resolved
    }

    const body = JSON.stringify(payload)
    const run = async () => {
      try {
        await fetch(hook.url, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            ...resolvedHeaders,
          },
          body,
          signal: AbortSignal.timeout((hook.timeout ?? 30) * 1000),
        })
      } catch (err) {
        console.warn(chalk.yellow(`  ⚠  HTTP hook failed: ${hook.url} — ${err}`))
      }
    }

    if (hook.once) {
      await run()
    } else {
      setImmediate(() => { run().catch(() => {}) })
    }
  }
}
