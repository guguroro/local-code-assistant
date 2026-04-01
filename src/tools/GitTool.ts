/**
 * GitTool — lets the model run Git operations directly.
 *
 * Design: single tool with an `action` discriminator field, similar to Claude
 * Code's pattern of composing related operations into one tool to reduce
 * schema bloat. Actions: status | diff | log | add | commit | branch | stash
 *
 * Key safety decisions:
 *  - Read-only actions (status, diff, log, branch list) need no permission prompt
 *  - Write actions (add, commit, push, stash) ask for confirmation
 *  - push is intentionally excluded (too dangerous in automated contexts)
 *  - Output capped at 8KB to avoid flooding context
 */

import { execSync } from 'child_process'
import { z } from 'zod'
import type { Tool, ToolCallOptions } from './Tool.js'
import type { ToolResult } from '../engine/types.js'

// ── Schema ────────────────────────────────────────────────────────────────────

const InputSchema = z.object({
  action: z.enum([
    'status',   // git status --short
    'diff',     // git diff [--staged] [-- path]
    'log',      // git log --oneline -n N
    'add',      // git add <paths>
    'commit',   // git commit -m <message>
    'branch',   // git branch --list
    'stash',    // git stash [pop|list]
    'restore',  // git restore <paths> (discard working-tree changes)
  ]).describe('Git action to perform.'),

  paths: z
    .array(z.string())
    .optional()
    .describe('File paths for add/diff/restore. Omit for whole-repo operations.'),

  message: z
    .string()
    .optional()
    .describe('Commit message. Required for action=commit.'),

  staged: z
    .boolean()
    .optional()
    .describe('For diff: show staged changes (default false = working tree).'),

  n: z
    .number()
    .optional()
    .describe('For log: number of commits to show (default 20).'),

  stash_action: z
    .enum(['push', 'pop', 'list'])
    .optional()
    .describe('For stash: sub-action (default push).'),
})

type Input = z.infer<typeof InputSchema>

// ── Read-only actions ─────────────────────────────────────────────────────────

const READ_ONLY_ACTIONS = new Set<Input['action']>(['status', 'diff', 'log', 'branch'])

// ── Max output size ───────────────────────────────────────────────────────────

const MAX_OUTPUT_CHARS = 8_000

// ── Tool ──────────────────────────────────────────────────────────────────────

export const GitTool: Tool<typeof InputSchema> = {
  name: 'Git',
  aliases: ['git'],
  searchHint: 'git status diff commit add branch log stash version control',
  inputSchema: InputSchema,
  maxResultSizeChars: MAX_OUTPUT_CHARS,

  description: (input: Input) => {
    const base = `git ${input.action}`
    if (input.paths?.length) return `${base} ${input.paths.join(' ')}`
    if (input.message) return `${base} -m "${input.message.slice(0, 40)}"`
    return base
  },

  isReadOnly: (input: Input) => READ_ONLY_ACTIONS.has(input.action),
  isDestructive: (input: Input) => input.action === 'restore' || input.action === 'stash',

  async call(input: Input, options: ToolCallOptions): Promise<ToolResult> {
    const { cwd, permissionManager } = options

    // ── Permission check for write ops ───────────────────────────────────────
    if (!READ_ONLY_ACTIONS.has(input.action)) {
      const denied = await permissionManager.checkPermission({
        toolName: 'Git',
        description: `git ${input.action}${input.message ? ` -m "${input.message.slice(0, 40)}"` : ''}`,
        isDestructive: input.action === 'restore' || input.action === 'stash',
        isReadOnly: false,
      })
      if (denied) return { output: denied, isError: true }
    }

    // ── Build command ─────────────────────────────────────────────────────────
    let cmd: string
    const escapedPaths = (input.paths ?? []).map(p => `"${p.replace(/"/g, '\\"')}"`)

    switch (input.action) {
      case 'status':
        cmd = 'git status --short --branch'
        break

      case 'diff':
        cmd = input.staged ? 'git diff --staged' : 'git diff'
        if (escapedPaths.length) cmd += ' -- ' + escapedPaths.join(' ')
        break

      case 'log':
        cmd = `git log --oneline --decorate -n ${input.n ?? 20}`
        break

      case 'add':
        if (!input.paths?.length) return { output: 'Error: add requires paths', isError: true }
        cmd = 'git add -- ' + escapedPaths.join(' ')
        break

      case 'commit':
        if (!input.message) return { output: 'Error: commit requires a message', isError: true }
        cmd = `git commit -m "${input.message.replace(/"/g, '\\"')}"`
        break

      case 'branch':
        cmd = 'git branch --list -v'
        break

      case 'stash': {
        const sub = input.stash_action ?? 'push'
        cmd = sub === 'list' ? 'git stash list'
          : sub === 'pop' ? 'git stash pop'
          : 'git stash push'
        break
      }

      case 'restore':
        if (!input.paths?.length) return { output: 'Error: restore requires paths', isError: true }
        cmd = 'git restore -- ' + escapedPaths.join(' ')
        break

      default:
        return { output: `Error: unknown action ${input.action}`, isError: true }
    }

    // ── Execute ───────────────────────────────────────────────────────────────
    try {
      const raw = execSync(cmd, {
        cwd,
        encoding: 'utf-8',
        timeout: 15_000,
        stdio: ['pipe', 'pipe', 'pipe'],
      })
      const output = (raw ?? '').trimEnd()
      return {
        output: output.length > MAX_OUTPUT_CHARS
          ? output.slice(0, MAX_OUTPUT_CHARS) + `\n…(truncated, ${output.length} chars total)`
          : output || '(no output)',
      }
    } catch (err: unknown) {
      const e = err as { stdout?: string; stderr?: string; message?: string }
      const detail = (e.stderr ?? e.stdout ?? e.message ?? String(err)).trimEnd()
      return {
        output: `git ${input.action} failed:\n${detail.slice(0, 2000)}`,
        isError: true,
      }
    }
  },
}
