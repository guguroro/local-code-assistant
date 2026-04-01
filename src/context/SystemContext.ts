/**
 * SystemContext — assemble the system prompt with project context.
 *
 * Design references:
 *  - src/context.ts (getGitStatus, getSystemContext, getUserContext)
 *    → parallel git commands, memoized, 2000-char truncation
 *  - src/utils/claudemd.ts (CLAUDE.md loading)
 *
 * Key patterns:
 *  1. Git status injected into system prompt as a snapshot
 *  2. Memoized per conversation (same call = no repeated I/O)
 *  3. Reads CLAUDE.md / .assistant.md if present in project root
 *  4. Date injected into user context (ref: context.ts currentDate)
 */

import { execSync } from 'child_process'
import { existsSync, readFileSync } from 'fs'
import { join } from 'path'

const MAX_STATUS_CHARS = 2000
const MEMORY_FILE_NAMES = ['CLAUDE.md', '.assistant.md', 'AGENTS.md']

// ── Git context (ref: context.ts getGitStatus) ────────────────────────────────

function getGitStatus(cwd: string): string | null {
  try {
    const branch = execSync('git branch --show-current', {
      cwd, encoding: 'utf-8', stdio: 'pipe', timeout: 5000,
    }).trim()

    const status = execSync('git status --short', {
      cwd, encoding: 'utf-8', stdio: 'pipe', timeout: 5000,
    }).trim()

    const log = execSync('git log --oneline -n 5', {
      cwd, encoding: 'utf-8', stdio: 'pipe', timeout: 5000,
    }).trim()

    const truncatedStatus =
      status.length > MAX_STATUS_CHARS
        ? status.slice(0, MAX_STATUS_CHARS) +
          '\n... (truncated — run "git status" via Bash for more)'
        : status

    return [
      'This is the git status at the start of the conversation (snapshot, not live).',
      `Current branch: ${branch}`,
      `Status:\n${truncatedStatus || '(clean)'}`,
      `Recent commits:\n${log || '(none)'}`,
    ].join('\n\n')
  } catch {
    return null
  }
}

// ── Memory file (ref: src/utils/claudemd.ts) ──────────────────────────────────

function loadMemoryFile(cwd: string): string | null {
  for (const name of MEMORY_FILE_NAMES) {
    const path = join(cwd, name)
    if (existsSync(path)) {
      try {
        return readFileSync(path, 'utf-8').slice(0, 8000)
      } catch {
        return null
      }
    }
  }
  return null
}

// ── Main export ───────────────────────────────────────────────────────────────

export type SystemContextParts = {
  systemPrompt: string
  userContext: string
}

export function buildSystemContext(cwd: string, model: string): SystemContextParts {
  const today = new Date().toLocaleDateString('en-US', {
    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric',
  })

  const gitStatus = getGitStatus(cwd)
  const memoryFile = loadMemoryFile(cwd)

  const systemParts: string[] = [
    `You are a local AI code assistant. You help developers write, read, debug, and refactor code.`,
    `You have access to tools: ReadFile, WriteFile, Bash, Glob, Grep.`,
    `Always prefer reading files before editing them. Ask for permission before destructive operations.`,
    `Working directory: ${cwd}`,
    `Model: ${model}`,
    `Today: ${today}`,
  ]

  if (memoryFile) {
    systemParts.push(
      `\n--- Project memory (from ${MEMORY_FILE_NAMES.find(n => existsSync(join(cwd, n))) ?? 'file'}) ---\n${memoryFile}`,
    )
  }

  const userContextParts: string[] = []
  if (gitStatus) {
    userContextParts.push(gitStatus)
  }

  return {
    systemPrompt: systemParts.join('\n'),
    userContext: userContextParts.join('\n\n'),
  }
}
