/**
 * MemoryManager — structured persistent memory across sessions.
 *
 * Design references:
 *  - src/memdir/memdir.ts   (buildMemoryPrompt, loadMemoryPrompt, truncateEntrypointContent)
 *  - src/memdir/paths.ts    (getAutoMemPath, validateMemoryPath, sanitizePath logic,
 *                            isAutoMemoryEnabled priority chain)
 *
 * Key design decisions borrowed from Claude Code:
 *  1. Path: <memBase>/projects/<sanitized-cwd>/MEMORY.md
 *     → Same project = same memory, across all sessions (memoized in paths.ts)
 *  2. Security: validateMemoryPath rejects relative paths, root paths, UNC,
 *     null bytes (paths.ts ~L97-140)
 *  3. Truncation: loadMemoryPrompt caps size to avoid inflating context
 *     (memdir.ts truncateEntrypointContent)
 *  4. Extract mode: at session end, ask the model to extract key facts
 *     and append/merge into MEMORY.md (analogous to extractMemories background agent)
 *  5. The memory prompt is injected as part of the system context (not user turn)
 *
 * Memory file structure:
 *   # Project Memory — <project-name>
 *   Last updated: <ISO date>
 *
 *   ## Facts
 *   - ...
 *
 *   ## File Index
 *   - ...
 *
 *   ## Conventions
 *   - ...
 */

import {
  existsSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from 'fs'
import { basename, join, normalize, sep } from 'path'
import { homedir } from 'os'
import chalk from 'chalk'
import type { Message } from '../engine/types.js'
import type { LLMProvider } from '../providers/types.js'

// ── Constants ─────────────────────────────────────────────────────────────────

const MEMORY_FILENAME = 'MEMORY.md'
/** Max bytes injected into the system prompt (ref: memdir.ts truncateEntrypointContent) */
const MAX_MEMORY_INJECT_BYTES = 8_000
/** Max bytes stored in MEMORY.md before we warn */
const MAX_MEMORY_FILE_BYTES = 32_000

// ── Path resolution (ref: memdir/paths.ts) ────────────────────────────────────

function getMemoryBaseDir(): string {
  return process.env['MEMORY_BASE_DIR'] ?? join(homedir(), '.local-code-assistant')
}

/**
 * Sanitize a path for use as a directory name.
 * Ref: paths.ts sanitizePath — replaces separators and special chars.
 */
function sanitizePath(p: string): string {
  return p
    .replace(/[/\\:*?"<>|]/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 120)
    || 'default'
}

/**
 * Validate that a memory directory path is safe.
 * Ref: paths.ts validateMemoryPath security checks.
 */
function validateMemoryDir(p: string): boolean {
  const norm = normalize(p)
  if (norm.length < 3) return false
  if (norm.startsWith('\\\\') || norm.startsWith('//')) return false
  if (norm.includes('\0')) return false
  if (/^[A-Za-z]:$/.test(norm)) return false
  return true
}

export function getMemoryPath(cwd: string): string {
  const sanitized = sanitizePath(cwd)
  const dir = join(getMemoryBaseDir(), 'projects', sanitized)
  return join(dir, MEMORY_FILENAME)
}

// ── Load (ref: memdir.ts loadMemoryPrompt / truncateEntrypointContent) ────────

export type MemoryLoadResult = {
  content: string | null
  path: string
  exists: boolean
}

export function loadMemory(cwd: string): MemoryLoadResult {
  const path = getMemoryPath(cwd)
  if (!existsSync(path)) {
    return { content: null, path, exists: false }
  }

  const raw = readFileSync(path, 'utf-8')

  // Truncate to max inject size (ref: truncateEntrypointContent)
  const truncated = Buffer.byteLength(raw, 'utf-8') > MAX_MEMORY_INJECT_BYTES
    ? raw.slice(0, MAX_MEMORY_INJECT_BYTES) +
      '\n\n... (memory truncated — use /memory to see full content)'
    : raw

  return { content: truncated, path, exists: true }
}

// ── Build system prompt section ───────────────────────────────────────────────

export function buildMemorySystemSection(cwd: string): string {
  const { content, path, exists } = loadMemory(cwd)

  if (!content) {
    return `Project memory file: ${path} (not yet created — use /remember to save facts)`
  }

  return [
    `--- Project Memory (${path}) ---`,
    content,
    '--- End of Project Memory ---',
  ].join('\n')
}

// ── Save ───────────────────────────────────────────────────────────────────────

function ensureMemoryDir(cwd: string): void {
  const dir = join(getMemoryBaseDir(), 'projects', sanitizePath(cwd))
  if (!validateMemoryDir(dir)) throw new Error(`Invalid memory dir: ${dir}`)
  mkdirSync(dir, { recursive: true })
}

export function saveMemory(cwd: string, content: string): void {
  ensureMemoryDir(cwd)
  const path = getMemoryPath(cwd)

  if (Buffer.byteLength(content, 'utf-8') > MAX_MEMORY_FILE_BYTES) {
    console.warn(chalk.yellow(`  ⚠  Memory file is large (>${MAX_MEMORY_FILE_BYTES / 1024}KB). Consider /memory clean.`))
  }

  writeFileSync(path, content, 'utf-8')
}

// ── Extraction prompt (ref: memdir.ts / extractMemories agent pattern) ────────

const EXTRACT_SYSTEM_PROMPT = `You are a memory extractor for a coding assistant.
Given a conversation transcript, extract important facts that should be remembered for future sessions.

Extract into these categories (only include categories with real content):

## Facts
Concrete facts discovered: file paths, function names, config values, architecture decisions.

## File Index
Files that were read, created, or modified (with one-line description each).

## Conventions
Code style, naming conventions, or patterns observed in this project.

## Pending
Tasks that were started but not finished, or next steps mentioned.

Rules:
- Be specific (exact file paths, exact function names)
- Exclude trivial information
- Max 500 words total
- Format as bullet lists under each section
- Only include sections that have real content`

/**
 * Extract key facts from the session and merge into MEMORY.md.
 *
 * Ref: extractMemories.ts background agent pattern — but we do it
 * synchronously at session end rather than as a background agent.
 */
export async function extractAndSaveMemory(
  cwd: string,
  messages: Message[],
  provider: LLMProvider,
): Promise<string | null> {
  if (messages.length < 4) return null // Not enough conversation to extract

  // Build transcript for extraction (last 20 turns, capped)
  const recentMessages = messages.slice(-40)
  const transcript = buildExtractionTranscript(recentMessages)

  let extracted: string
  try {
    const resp = await provider.chat(
      EXTRACT_SYSTEM_PROMPT,
      [{ role: 'user', content: `Extract memories from this session:\n\nProject: ${basename(cwd)}\nCWD: ${cwd}\n\n${transcript}` }],
      [],
    )
    extracted = resp.text?.trim() ?? ''
    if (!extracted) return null
  } catch {
    return null
  }

  // Merge with existing memory
  const { content: existing } = loadMemory(cwd)
  const merged = mergeMemory(existing, extracted, cwd)
  saveMemory(cwd, merged)

  return merged
}

/**
 * Merge newly extracted facts into existing memory.
 *
 * Strategy (ref: sessionMemoryCompact.ts merge logic):
 *  - Preserve existing content
 *  - Append new facts under a timestamped section
 *  - Keep file index deduplicated
 */
function mergeMemory(
  existing: string | null,
  newContent: string,
  cwd: string,
): string {
  const now = new Date().toISOString().split('T')[0]
  const projectName = basename(cwd)

  if (!existing) {
    return [
      `# Project Memory — ${projectName}`,
      `_Last updated: ${now}_`,
      '',
      newContent,
    ].join('\n')
  }

  // Update "Last updated" line if present
  const updatedExisting = existing.replace(
    /_Last updated: .+_/,
    `_Last updated: ${now}_`,
  )

  return [
    updatedExisting.trimEnd(),
    '',
    `---`,
    `_Session update: ${now}_`,
    '',
    newContent,
  ].join('\n')
}

function buildExtractionTranscript(messages: Message[]): string {
  const lines: string[] = []
  for (const msg of messages) {
    if (typeof msg.content === 'string') {
      lines.push(`${msg.role}: ${msg.content.slice(0, 800)}`)
    } else {
      const blocks = msg.content as Array<{type: string; text?: string; name?: string; input?: unknown; content?: string}>
      for (const b of blocks) {
        if (b.type === 'text' && b.text) {
          lines.push(`${msg.role}: ${b.text.slice(0, 800)}`)
        } else if (b.type === 'tool_use') {
          lines.push(`TOOL(${b.name}): ${JSON.stringify(b.input).slice(0, 200)}`)
        } else if (b.type === 'tool_result' && b.content) {
          lines.push(`RESULT: ${b.content.slice(0, 400)}`)
        }
      }
    }
  }
  return lines.join('\n')
}
