/**
 * BashTool — run shell commands with timeout and permission control.
 *
 * Ref: src/tools/BashTool/ (Claude Code)
 *   - Hard timeout (default 30s, configurable via input)
 *   - Permission check for every execution — especially for destructive cmds
 *   - Output truncation with ellipsis when stdout/stderr are too long
 *   - Banned-command list for catastrophic operations (rm -rf /, mkfs, etc.)
 *
 * [NEW] Pre-analysis (ref: src/tools/BashTool/bashPermissions.ts):
 *   - stripSafeWrappers: strips timeout/nice/nohup/env var prefixes before matching
 *   - analyzeCommand: detects high-risk patterns (sudo, curl|sh, overwrite, network)
 *     and returns a risk level + reason used to guide the permission prompt
 *   - This matches Claude Code's bashPermissions.ts multi-tier analysis approach
 *     (exact-match rules → prefix-match → risk-assessment → ask)
 */

import { execSync } from 'child_process'
import { z } from 'zod'
import chalk from 'chalk'
import type { Tool, ToolCallOptions } from './Tool.js'
import type { ToolResult } from '../engine/types.js'

const DEFAULT_TIMEOUT_MS = 30_000
const MAX_OUTPUT_CHARS = 30_000

// ── Banned patterns (always denied, regardless of mode) ───────────────────────
const BANNED_PATTERNS: RegExp[] = [
  /rm\s+-rf\s+[/\\]\s*/,             // rm -rf /
  /rm\s+-rf\s+--no-preserve-root/,
  /mkfs/,
  /dd\s+if=/,
  /:\s*\(\s*\)\s*\{.*\|\s*:\s*&/,   // fork bomb
  /shutdown\s/,
  /reboot\s/,
  /halt\s/,
  /format\s+[a-z]:/i,               // Windows format C:
  /del\s+\/[sf]/i,                   // Windows del /S /F
  /reg\s+delete/i,                   // Windows registry delete
]

// ── Safe wrappers to strip before risk analysis ───────────────────────────────
// Ref: bashPermissions.ts stripSafeWrappers
const SAFE_WRAPPER_PATTERNS: RegExp[] = [
  /^timeout\s+\S+\s+/,
  /^time\s+/,
  /^nice(?:\s+-n\s+-?\d+)?\s+/,
  /^nohup\s+/,
  /^stdbuf\s+(?:-[ioe]\S+\s+)+/,
]

const ENV_VAR_PREFIX = /^[A-Za-z_][A-Za-z0-9_]*=[^\s]*\s+/

/**
 * Strip safe wrappers (timeout, nice, env vars) to get the core command.
 * Ref: bashPermissions.ts stripSafeWrappers
 */
function stripSafeWrappers(cmd: string): string {
  let s = cmd.trim()
  let prev = ''
  while (s !== prev) {
    prev = s
    // Strip comment lines
    s = s.split('\n').filter(l => !/^\s*#/.test(l) && l.trim() !== '').join('\n')
    // Strip env var prefix
    if (ENV_VAR_PREFIX.test(s)) s = s.replace(ENV_VAR_PREFIX, '')
    // Strip safe wrappers
    for (const p of SAFE_WRAPPER_PATTERNS) s = s.replace(p, '')
  }
  return s.trim()
}

// ── Risk analysis ─────────────────────────────────────────────────────────────
// Ref: bashPermissions.ts checkSemantics + high-risk pattern detection

type RiskLevel = 'low' | 'medium' | 'high' | 'critical'

type RiskAnalysis = {
  level: RiskLevel
  reasons: string[]
  isSafeReadOnly: boolean
}

/** High-risk patterns and their descriptions */
const RISK_PATTERNS: Array<{ pattern: RegExp; level: RiskLevel; reason: string }> = [
  // Critical: code execution from network
  { pattern: /curl\s+.*\|\s*(?:sh|bash|zsh|fish)/,   level: 'critical', reason: 'Downloads and executes remote code (curl|sh)' },
  { pattern: /wget\s+.*\|\s*(?:sh|bash)/,             level: 'critical', reason: 'Downloads and executes remote code (wget|sh)' },
  { pattern: /\$\(\s*curl/,                           level: 'critical', reason: 'Command substitution with curl' },

  // Critical: privilege escalation
  { pattern: /\bsudo\b/,                              level: 'critical', reason: 'Requires elevated privileges (sudo)' },
  { pattern: /\bsu\s+-\b/,                            level: 'critical', reason: 'Switches to root user' },

  // High: destructive file operations
  { pattern: /\brm\s+/,                               level: 'high',     reason: 'Deletes files (rm)' },
  { pattern: /\brmdir\b/,                             level: 'high',     reason: 'Deletes directory (rmdir)' },
  { pattern: /\bmv\s+/,                               level: 'high',     reason: 'Moves/renames files (mv)' },
  { pattern: />\s*\/[a-z]/,                           level: 'high',     reason: 'Redirects output to system path' },
  { pattern: /\btruncate\b/,                          level: 'high',     reason: 'Truncates file contents' },
  { pattern: /\bchmod\s+[0-7]{3,4}/,                 level: 'high',     reason: 'Changes file permissions' },
  { pattern: /\bchown\b/,                             level: 'high',     reason: 'Changes file ownership' },

  // High: network operations
  { pattern: /\bcurl\b/,                              level: 'medium',   reason: 'Makes network request (curl)' },
  { pattern: /\bwget\b/,                              level: 'medium',   reason: 'Makes network request (wget)' },
  { pattern: /\bnpm\s+install\b/,                     level: 'medium',   reason: 'Installs npm packages' },
  { pattern: /\bpip\s+install\b/,                     level: 'medium',   reason: 'Installs Python packages' },
  { pattern: /\bapt\s+install\b/,                     level: 'medium',   reason: 'Installs system packages (apt)' },

  // Medium: process control
  { pattern: /\bkill\b/,                              level: 'medium',   reason: 'Kills processes' },
  { pattern: /\bpkill\b/,                             level: 'medium',   reason: 'Kills processes by name' },
]

const SAFE_READ_ONLY_PREFIXES = [
  'cat ', 'ls', 'echo ', 'pwd', 'whoami', 'date', 'which ',
  'git log', 'git status', 'git diff', 'git show', 'git branch',
  'head ', 'tail ', 'wc ', 'grep ', 'rg ', 'find ', 'tree',
  'npm list', 'pip list', 'node --version', 'python --version',
  'type ', 'where ', 'Get-',  // PowerShell read cmds
]

function analyzeCommand(raw: string): RiskAnalysis {
  const stripped = stripSafeWrappers(raw)
  const lower = stripped.toLowerCase()

  // Check safe read-only prefix
  const isSafeReadOnly = SAFE_READ_ONLY_PREFIXES.some(
    p => lower === p.trimEnd() || lower.startsWith(p.toLowerCase()),
  )

  if (isSafeReadOnly) {
    return { level: 'low', reasons: [], isSafeReadOnly: true }
  }

  let maxLevel: RiskLevel = 'low'
  const reasons: string[] = []

  const levelOrder: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2, critical: 3 }

  for (const { pattern, level, reason } of RISK_PATTERNS) {
    if (pattern.test(stripped)) {
      reasons.push(reason)
      if (levelOrder[level] > levelOrder[maxLevel]) maxLevel = level
    }
  }

  return { level: maxLevel, reasons, isSafeReadOnly: false }
}

// ── Schema ────────────────────────────────────────────────────────────────────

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

// ── Tool ──────────────────────────────────────────────────────────────────────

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

  isReadOnly: (input: Input) => analyzeCommand(input.command).isSafeReadOnly,

  isDestructive: (input: Input) => {
    const { level } = analyzeCommand(input.command)
    return level === 'high' || level === 'critical'
  },

  async call(input: Input, options: ToolCallOptions): Promise<ToolResult> {
    // ── 1. Banned pattern check ───────────────────────────────────────────────
    for (const pattern of BANNED_PATTERNS) {
      if (pattern.test(input.command)) {
        return { output: `Error: Command banned for safety: ${input.command}`, isError: true }
      }
    }

    // ── 2. Pre-analysis (ref: bashPermissions.ts analyzeCommand) ─────────────
    const risk = analyzeCommand(input.command)

    // Build a richer description for the permission prompt
    const riskHint = risk.reasons.length
      ? `\n  Risk: [${risk.level.toUpperCase()}] ${risk.reasons.join('; ')}`
      : ''
    const permDesc = (input.description ?? `Run: ${input.command}`) + riskHint

    // ── 3. Permission check ───────────────────────────────────────────────────
    const denied = await options.permissionManager.checkPermission({
      toolName: 'Bash',
      description: permDesc,
      isDestructive: risk.level === 'high' || risk.level === 'critical',
      isReadOnly: risk.isSafeReadOnly,
      riskLevel: risk.level,
    })
    if (denied) return { output: denied, isError: true }

    // ── 4. Execute ────────────────────────────────────────────────────────────
    const timeout = input.timeout ?? DEFAULT_TIMEOUT_MS

    try {
      const stdout = execSync(input.command, {
        cwd: options.cwd,
        timeout,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      return { output: truncateOutput(stdout.toString()) || '(no output)' }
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

// ── Export for testing ────────────────────────────────────────────────────────

export { analyzeCommand, stripSafeWrappers }

function truncateOutput(output: string): string {
  if (output.length <= MAX_OUTPUT_CHARS) return output
  const half = MAX_OUTPUT_CHARS / 2
  return (
    output.slice(0, half) +
    chalk.gray(`\n... (${output.length - MAX_OUTPUT_CHARS} chars truncated) ...\n`) +
    output.slice(-half)
  )
}
