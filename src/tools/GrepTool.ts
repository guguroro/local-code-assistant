/**
 * GrepTool — search file contents using regex.
 *
 * Ref: src/tools/ (Grep tool in Claude Code)
 *   - isReadOnly = true
 *   - Context lines (-B/-A) for surrounding code
 *   - Output truncation for large result sets
 */

import { execSync } from 'child_process'
import { resolve } from 'path'
import { z } from 'zod'
import type { Tool, ToolCallOptions } from './Tool.js'
import type { ToolResult } from '../engine/types.js'

const MAX_OUTPUT_CHARS = 20_000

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
    const caseFlag = input.caseSensitive === true ? '' : '-i'

    // Build rg (ripgrep) command — fall back to grep if rg not available
    const rgAvailable = isCommandAvailable('rg')
    let cmd: string

    if (rgAvailable) {
      const globFlag = input.glob ? `--glob "${input.glob}"` : ''
      cmd = [
        'rg',
        '--color=never',
        '--line-number',
        '--no-heading',
        caseFlag,
        `-C ${context}`,
        globFlag,
        `--max-count 200`,
        `"${escapeShell(input.pattern)}"`,
        `"${searchPath}"`,
      ]
        .filter(Boolean)
        .join(' ')
    } else {
      const includeFlag = input.glob ? `--include="${input.glob}"` : ''
      cmd = [
        'grep',
        '-rn',
        caseFlag,
        `-C ${context}`,
        includeFlag,
        `"${escapeShell(input.pattern)}"`,
        `"${searchPath}"`,
      ]
        .filter(Boolean)
        .join(' ')
    }

    try {
      const output = execSync(cmd, {
        cwd: options.cwd,
        timeout: 15_000,
        encoding: 'utf-8',
        stdio: ['pipe', 'pipe', 'pipe'],
      })

      if (!output.trim()) {
        return { output: 'No matches found.' }
      }

      const truncated = output.length > MAX_OUTPUT_CHARS
      return {
        output: truncated
          ? output.slice(0, MAX_OUTPUT_CHARS) +
            `\n... (output truncated at ${MAX_OUTPUT_CHARS} chars)`
          : output,
      }
    } catch (err: unknown) {
      const e = err as { status?: number; stdout?: Buffer | string }
      // exit code 1 = no matches (not an error for grep/rg)
      if (e.status === 1) {
        return { output: 'No matches found.' }
      }
      return { output: `Search error: ${err}`, isError: true }
    }
  },
}

function isCommandAvailable(cmd: string): boolean {
  try {
    execSync(`${process.platform === 'win32' ? 'where' : 'which'} ${cmd}`, {
      stdio: 'pipe',
    })
    return true
  } catch {
    return false
  }
}

function escapeShell(str: string): string {
  return str.replace(/"/g, '\\"')
}
