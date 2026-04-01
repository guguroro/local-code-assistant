/**
 * WriteFileTool — write or overwrite a file.
 *
 * Ref: src/tools/ (Write tool in Claude Code)
 *   - isDestructive = true when file already exists (overwrite)
 *   - Permission check before every write
 *   - Creates parent directories automatically
 */

import { writeFileSync, existsSync, mkdirSync } from 'fs'
import { resolve, dirname } from 'path'
import { z } from 'zod'
import type { Tool, ToolCallOptions } from './Tool.js'
import type { ToolResult } from '../engine/types.js'

const InputSchema = z.object({
  path: z.string().describe('Absolute or relative path to write to'),
  content: z.string().describe('Complete file content to write'),
})

type Input = z.infer<typeof InputSchema>

export const WriteFileTool: Tool<typeof InputSchema> = {
  name: 'WriteFile',
  aliases: ['Write', 'write_file'],
  searchHint: 'write create file save content',
  inputSchema: InputSchema,
  maxResultSizeChars: 500,

  description: (input: Input) =>
    input.path
      ? `Write ${input.path}`
      : 'Write content to a file (creates or overwrites)',

  isReadOnly: () => false,

  isDestructive: (input: Input) => existsSync(input.path ?? ''),

  async call(input: Input, options: ToolCallOptions): Promise<ToolResult> {
    const absPath = resolve(options.cwd, input.path)
    const fileExists = existsSync(absPath)
    const lineCount = input.content.split('\n').length

    const allowed = await options.permissionManager.checkPermission(
      'WriteFile',
      fileExists ? `Overwrite ${absPath}` : `Create ${absPath}`,
      fileExists,
      `${lineCount} lines`,
    )

    if (!allowed) {
      return { output: `Permission denied: write to ${absPath}`, isError: true }
    }

    try {
      mkdirSync(dirname(absPath), { recursive: true })
      writeFileSync(absPath, input.content, 'utf-8')
      return {
        output: fileExists
          ? `Updated ${absPath} (${lineCount} lines)`
          : `Created ${absPath} (${lineCount} lines)`,
      }
    } catch (err) {
      return { output: `Error writing file: ${err}`, isError: true }
    }
  },
}
