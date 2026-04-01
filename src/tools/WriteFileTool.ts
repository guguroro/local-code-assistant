/**
 * WriteFileTool — write or overwrite a file.
 *
 * Ref: src/tools/ (Write tool in Claude Code)
 *   - isDestructive = true when file already exists (overwrite)
 *   - Permission check before every write
 *   - Creates parent directories automatically
 *   - [NEW] FileHistory backup before overwrite (ref: fileHistoryTrackEdit)
 */

import { writeFileSync, existsSync, mkdirSync } from 'fs'
import { resolve, dirname } from 'path'
import { z } from 'zod'
import type { Tool, ToolCallOptions } from './Tool.js'
import type { ToolResult } from '../engine/types.js'
import { trackFileEdit } from '../history/FileHistory.js'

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

    const denied = await options.permissionManager.checkPermission({
      toolName: 'WriteFile',
      description: fileExists ? `Overwrite ${absPath}` : `Create ${absPath}`,
      isDestructive: fileExists,
      isReadOnly: false,
    })

    if (denied) return { output: denied, isError: true }

    // Backup before overwrite (ref: fileHistoryTrackEdit)
    if (fileExists) {
      await trackFileEdit(absPath)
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
