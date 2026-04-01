/**
 * ReadFileTool — read a file from disk.
 *
 * Ref: src/tools/ (Read tool in Claude Code)
 *   - maxResultSizeChars = Infinity (tool self-limits via line/byte caps)
 *   - isReadOnly = true (no side effects)
 *   - Supports offset + limit for large files (same as Claude Code's Read tool)
 */

import { readFileSync, statSync } from 'fs'
import { resolve } from 'path'
import { z } from 'zod'
import type { Tool, ToolCallOptions } from './Tool.js'
import type { ToolResult } from '../engine/types.js'

const MAX_LINES = 2000
const MAX_BYTES = 1_000_000 // 1 MB hard cap

const InputSchema = z.object({
  path: z.string().describe('Absolute or relative path to the file'),
  offset: z
    .number()
    .optional()
    .describe('1-based line number to start reading from'),
  limit: z
    .number()
    .optional()
    .describe(`Maximum number of lines to read (max ${MAX_LINES})`),
})

type Input = z.infer<typeof InputSchema>

export const ReadFileTool: Tool<typeof InputSchema> = {
  name: 'ReadFile',
  aliases: ['Read', 'read_file'],
  searchHint: 'read file contents view source code',
  inputSchema: InputSchema,
  maxResultSizeChars: Infinity,

  description: (input: Input) =>
    input.path
      ? `Read file: ${input.path}`
      : 'Read the contents of a file from the filesystem',

  isReadOnly: () => true,
  isDestructive: () => false,

  async call(input: Input, _options: ToolCallOptions): Promise<ToolResult> {
    const absPath = resolve(_options.cwd, input.path)

    let stat: ReturnType<typeof statSync>
    try {
      stat = statSync(absPath)
    } catch {
      return { output: `Error: File not found: ${absPath}`, isError: true }
    }

    if (!stat.isFile()) {
      return { output: `Error: Path is a directory, not a file: ${absPath}`, isError: true }
    }

    if (stat.size > MAX_BYTES) {
      return {
        output: `Error: File too large (${(stat.size / 1024).toFixed(0)} KB). Use offset/limit to read sections.`,
        isError: true,
      }
    }

    let raw: string
    try {
      raw = readFileSync(absPath, 'utf-8')
    } catch (err) {
      return { output: `Error reading file: ${err}`, isError: true }
    }

    const allLines = raw.split('\n')
    const totalLines = allLines.length
    const offset = Math.max(1, input.offset ?? 1)
    const limit = Math.min(MAX_LINES, input.limit ?? MAX_LINES)
    const startIdx = offset - 1
    const endIdx = Math.min(startIdx + limit, totalLines)
    const lines = allLines.slice(startIdx, endIdx)

    // Add line numbers (ref: Claude Code Read tool output format)
    const numbered = lines
      .map((l, i) => `${String(startIdx + i + 1).padStart(6)}|${l}`)
      .join('\n')

    const footer =
      endIdx < totalLines
        ? `\n... (${totalLines - endIdx} more lines — use offset=${endIdx + 1} to continue)`
        : ''

    return { output: numbered + footer }
  },
}
