/**
 * BashTool — run shell commands with timeout and permission control.
 *
 * Ref: src/tools/ (Bash tool in Claude Code)
 *   - Hard timeout (default 30s, configurable via input)
 *   - Permission check for every execution — especially for destructive cmds
 *   - Output truncation with ellipsis when stdout/stderr are too long
 *   - Ref: src/Task.ts (task ID prefix 'b' for bash tasks)
 *   - Banned-command list for catastrophic operations (rm -rf /, mkfs, etc.)
 */

import { execSync } from 'child_process'
import { z } from 'zod'
import chalk from 'chalk'
import type { Tool, ToolCallOptions } from './Tool.js'
import type { ToolResult } from '../engine/types.js'

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_OUTPUT_CHARS = 30_000

/** Commands that are always denied regardless of permission mode */
const BANNED_PATTERNS = [
  /rm\s+-rf\s+\/\s*/,
  /mkfs/,
  /dd\s+if=/,
  /:\s*\(\s*\)\s*\{.*\|\s*:\s*&\s*\}/,  // fork bomb
  /shutdown/,
  /reboot/,
  /format\s+[a-z]:/i,  // Windows format
]

const InputSchema = z.object({
  command: z.string().describe('Shell command to execute'),
  description: z
    .string()
    .optional()
    .describe('Brief description of what this command does (shown in permission prompt)'),
  timeout: z
    .number()
    .optional()
    .describe('Timeout in milliseconds (default 30000)'),
})

type Input = z.infer<typeof InputSchema>

export const BashTool: Tool<typeof InputSchema> = {
  name: 'Bash',
  aliases: ['bash', 'shell', 'run_command'],
  searchHint: 'execute shell command run script terminal',
  inputSchema: InputSchema,
  maxResultSizeChars: MAX_OUTPUT_CHARS,

  description: (input: Input) =>
    input.command
      ? `Run: ${input.command.slice(0, 80)}${input.command.length > 80 ? '…' : ''}`
      : 'Execute a shell command and return stdout/stderr',

  isReadOnly: (input: Input) => {
    const cmd = input.command.trim()
    return (
      cmd.startsWith('cat ') ||
      cmd.startsWith('ls ') ||
      cmd === 'ls' ||
      cmd.startsWith('echo ') ||
      cmd.startsWith('git log') ||
      cmd.startsWith('git status') ||
      cmd.startsWith('git diff') ||
      cmd.startsWith('find ') ||
      cmd.startsWith('grep ') ||
      cmd.startsWith('rg ') ||
      cmd.startsWith('head ') ||
      cmd.startsWith('tail ') ||
      cmd.startsWith('wc ')
    )
  },

  isDestructive: (input: Input) => {
    const cmd = input.command.trim()
    return (
      cmd.includes('rm ') ||
      cmd.includes('rmdir') ||
      cmd.includes('mv ') ||
      cmd.includes('> ') ||
      cmd.includes('>>') ||
      cmd.includes('curl') ||
      cmd.includes('wget') ||
      cmd.includes('npm install') ||
      cmd.includes('pip install')
    )
  },

  async call(input: Input, options: ToolCallOptions): Promise<ToolResult> {
    // Always-deny banned patterns
    for (const pattern of BANNED_PATTERNS) {
      if (pattern.test(input.command)) {
        return {
          output: `Error: Command banned for safety: ${input.command}`,
          isError: true,
        }
      }
    }

    const allowed = await options.permissionManager.checkPermission(
      'Bash',
      input.description ?? `Run: ${input.command}`,
      BashTool.isDestructive!(input),
      input.command.slice(0, 120),
    )

    if (!allowed) {
      return { output: `Permission denied: ${input.command}`, isError: true }
    }

    const timeout = input.timeout ?? DEFAULT_TIMEOUT_MS

    try {
      const stdout = execSync(input.command, {
        cwd: options.cwd,
        timeout,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      })

      const trimmed = truncateOutput(stdout.toString())
      return { output: trimmed || '(no output)' }
    } catch (err: unknown) {
      const e = err as { stdout?: Buffer | string; stderr?: Buffer | string; message?: string }
      const stderr = e.stderr?.toString() ?? ''
      const stdout = e.stdout?.toString() ?? ''
      const combined = [stdout, stderr].filter(Boolean).join('\n')
      return {
        output: truncateOutput(combined || e.message || 'Command failed'),
        isError: true,
      }
    }
  },
}

function truncateOutput(output: string): string {
  if (output.length <= MAX_OUTPUT_CHARS) return output
  const half = MAX_OUTPUT_CHARS / 2
  return (
    output.slice(0, half) +
    chalk.gray(`\n... (${output.length - MAX_OUTPUT_CHARS} chars truncated) ...\n`) +
    output.slice(-half)
  )
}
