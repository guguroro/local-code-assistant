/**
 * GlobTool — find files matching glob patterns.
 *
 * Ref: src/tools/ (Glob tool in Claude Code)
 *   - isReadOnly = true
 *   - maxResults cap to avoid context overflow
 *   - Returns sorted by modification time (most recent first)
 */

import { globSync } from 'glob'
import { statSync } from 'fs'
import { resolve } from 'path'
import { z } from 'zod'
import type { Tool, ToolCallOptions } from './Tool.js'
import type { ToolResult } from '../engine/types.js'

const MAX_RESULTS = 200

const InputSchema = z.object({
  pattern: z.string().describe('Glob pattern, e.g. "**/*.ts" or "src/**/*.test.js"'),
  directory: z
    .string()
    .optional()
    .describe('Base directory to search in (default: current working directory)'),
})

type Input = z.infer<typeof InputSchema>

export const GlobTool: Tool<typeof InputSchema> = {
  name: 'Glob',
  aliases: ['glob', 'find_files'],
  searchHint: 'find files glob pattern list directory',
  inputSchema: InputSchema,
  maxResultSizeChars: 10_000,

  description: (input: Input) =>
    input.pattern
      ? `Find files: ${input.pattern}`
      : 'Find files matching a glob pattern',

  isReadOnly: () => true,
  isDestructive: () => false,

  async call(input: Input, options: ToolCallOptions): Promise<ToolResult> {
    const baseDir = input.directory
      ? resolve(options.cwd, input.directory)
      : options.cwd

    let matches: string[]
    try {
      matches = globSync(input.pattern, {
        cwd: baseDir,
        absolute: true,
        ignore: ['**/node_modules/**', '**/.git/**', '**/dist/**'],
        nodir: false,
      })
    } catch (err) {
      return { output: `Error: Invalid glob pattern: ${err}`, isError: true }
    }

    if (matches.length === 0) {
      return { output: 'No files found matching the pattern.' }
    }

    // Sort by modification time descending (ref: Claude Code Glob behavior)
    const sorted = matches
      .map(f => {
        try {
          return { path: f, mtime: statSync(f).mtimeMs }
        } catch {
          return { path: f, mtime: 0 }
        }
      })
      .sort((a, b) => b.mtime - a.mtime)
      .slice(0, MAX_RESULTS)
      .map(f => f.path)

    const truncated = matches.length > MAX_RESULTS
    const output = sorted.join('\n')
    const footer = truncated
      ? `\n(showing ${MAX_RESULTS} of ${matches.length} matches)`
      : `\n(${sorted.length} file${sorted.length !== 1 ? 's' : ''})`

    return { output: output + footer }
  },
}
