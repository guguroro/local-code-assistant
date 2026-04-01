/**
 * GrepTool — search file contents using regex.
 *
 * Ref: src/tools/ (Grep tool in Claude Code)
 *   - isReadOnly = true
 *   - Context lines before/after each match
 *   - Output truncation for large result sets
 *   - Priority: ripgrep → grep → pure-Node.js fallback (works on Windows with no tools)
 */

import { execSync } from 'child_process'
import { readdirSync, readFileSync, statSync } from 'fs'
import { resolve, relative } from 'path'
import { z } from 'zod'
import type { Tool, ToolCallOptions } from './Tool.js'
import type { ToolResult } from '../engine/types.js'

const MAX_OUTPUT_CHARS = 20_000
const MAX_FILE_SCAN = 500

const InputSchema = z.object({
  pattern: z.string().describe('Regular expression pattern to search for'),
  path: z
    .string()
    .optional()
    .describe('File or directory to search (default: current directory)'),
  glob: z
    .string()
    .optional()
    .describe('Glob pattern to filter files, e.g. "*.ts"'),
  contextLines: z
    .number()
    .optional()
    .describe('Number of context lines before and after each match (default 2)'),
  caseSensitive: z
    .boolean()
    .optional()
    .describe('Whether the search is case-sensitive (default false)'),
})

type Input = z.infer<typeof InputSchema>

export const GrepTool: Tool<typeof InputSchema> = {
  name: 'Grep',
  aliases: ['grep', 'search', 'search_files'],
  searchHint: 'search text regex content pattern find in files',
  inputSchema: InputSchema,
  maxResultSizeChars: MAX_OUTPUT_CHARS,

  description: (input: Input) =>
    input.pattern
      ? `Search for: ${input.pattern}`
      : 'Search file contents using a regex pattern',

  isReadOnly: () => true,
  isDestructive: () => false,

  async call(input: Input, options: ToolCallOptions): Promise<ToolResult> {
    const searchPath = input.path
      ? resolve(options.cwd, input.path)
      : options.cwd
    const context = input.contextLines ?? 2

    // Try rg first, then grep, then pure-Node fallback
    const useRg = isCommandAvailable('rg')
    const useGrep = !useRg && isCommandAvailable('grep')

    if (useRg || useGrep) {
      return runShellSearch(input, searchPath, context, useRg)
    }

    // Pure-Node.js fallback — always works, no external tools needed
    return runNodeSearch(input, searchPath, context)
  },
}

// ── Shell search (rg / grep) ──────────────────────────────────────────────────

function runShellSearch(
  input: Input,
  searchPath: string,
  context: number,
  useRg: boolean,
): ToolResult {
  const flags = input.caseSensitive === true ? '' : '-i'
  let cmd: string

  if (useRg) {
    const globFlag = input.glob ? `--glob "${input.glob}"` : ''
    // Use -- separator to prevent pattern being misinterpreted as flags
    cmd = `rg --color=never --line-number --no-heading ${flags} -C ${context} ${globFlag} --max-count 200 -- "${escapeShell(input.pattern)}" "${escapePath(searchPath)}"`
  } else {
    const includeFlag = input.glob ? `--include="${input.glob}"` : ''
    cmd = `grep -rn ${flags} -C ${context} ${includeFlag} -- "${escapeShell(input.pattern)}" "${escapePath(searchPath)}"`
  }

  try {
    const output = execSync(cmd, {
      timeout: 15_000,
      encoding: 'utf-8',
      stdio: ['pipe', 'pipe', 'pipe'],
    })
    if (!output.trim()) return { output: 'No matches found.' }
    return { output: truncate(output) }
  } catch (err: unknown) {
    const e = err as { status?: number }
    if (e.status === 1) return { output: 'No matches found.' }
    // Shell tool failed — fall through to Node.js search
    return runNodeSearch(input, searchPath, context)
  }
}

// ── Pure Node.js search (cross-platform fallback) ─────────────────────────────

function runNodeSearch(input: Input, searchPath: string, context: number): ToolResult {
  const flags = input.caseSensitive === true ? '' : 'i'
  let regex: RegExp
  try {
    regex = new RegExp(input.pattern, flags)
  } catch {
    return { output: `Error: Invalid regex: ${input.pattern}`, isError: true }
  }

  const files = collectFiles(searchPath, input.glob)
  const lines: string[] = []
  let matchCount = 0

  for (const filePath of files.slice(0, MAX_FILE_SCAN)) {
    let content: string
    try {
      content = readFileSync(filePath, 'utf-8')
    } catch {
      continue
    }

    const fileLines = content.split('\n')
    const matchedLineNums: number[] = []
    for (let i = 0; i < fileLines.length; i++) {
      if (regex.test(fileLines[i]!)) matchedLineNums.push(i)
    }
    if (matchedLineNums.length === 0) continue

    const relPath = relative(searchPath, filePath) || filePath
    const shown = new Set<number>()
    for (const mLine of matchedLineNums) {
      for (let c = Math.max(0, mLine - context); c <= Math.min(fileLines.length - 1, mLine + context); c++) {
        if (shown.has(c)) continue
        shown.add(c)
        const sep = c === mLine ? ':' : '-'
        lines.push(`${relPath}:${c + 1}${sep}${fileLines[c]}`)
        matchCount++
      }
      lines.push('--')
    }
  }

  if (matchCount === 0) return { output: 'No matches found.' }
  // Remove trailing '--'
  while (lines[lines.length - 1] === '--') lines.pop()
  return { output: truncate(lines.join('\n')) }
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function collectFiles(dir: string, glob?: string): string[] {
  const files: string[] = []
  const SKIP_DIRS = new Set(['node_modules', '.git', 'dist', '.next', '__pycache__'])

  // Simple glob suffix matcher
  const extFilter = glob
    ? (f: string) => {
        const ext = glob.replace(/^\*\*\/\*/, '').replace(/^\*/, '')
        return ext === '' || f.endsWith(ext)
      }
    : () => true

  function walk(p: string) {
    let stat: ReturnType<typeof statSync>
    try { stat = statSync(p) } catch { return }
    if (stat.isFile()) {
      if (extFilter(p)) files.push(p)
      return
    }
    if (!stat.isDirectory()) return
    let entries: string[]
    try { entries = readdirSync(p) } catch { return }
    for (const e of entries) {
      if (SKIP_DIRS.has(e)) continue
      walk(resolve(p, e))
    }
  }

  walk(dir)
  return files
}

function truncate(output: string): string {
  if (output.length <= MAX_OUTPUT_CHARS) return output
  return output.slice(0, MAX_OUTPUT_CHARS) + `\n... (output truncated at ${MAX_OUTPUT_CHARS} chars)`
}

function escapeShell(str: string): string {
  return str.replace(/\\/g, '\\\\').replace(/"/g, '\\"')
}

function escapePath(p: string): string {
  return p.replace(/\\/g, '/') // normalize to forward slashes for cross-platform shell compat
}

function isCommandAvailable(cmd: string): boolean {
  try {
    execSync(
      process.platform === 'win32' ? `where ${cmd}` : `which ${cmd}`,
      { stdio: 'pipe', timeout: 3000 },
    )
    return true
  } catch {
    return false
  }
}
