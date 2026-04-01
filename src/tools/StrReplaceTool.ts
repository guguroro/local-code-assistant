/**
 * StrReplaceTool — targeted text replacement inside existing files.
 *
 * Design references:
 *  - src/tools/FileEditTool/FileEditTool.ts  (call, validateInput, uniqueness check)
 *  - src/tools/FileEditTool/utils.ts         (findActualString, applyEditToFile,
 *                                             preserveQuoteStyle, applyEditToFile)
 *
 * Key design decisions borrowed from Claude Code:
 *  1. findActualString: exact match first, then quote-normalized match
 *     (handles curly quotes ← " " ' ' that LLMs sometimes emit)
 *  2. Uniqueness check: if old_string matches N>1 times and replace_all=false,
 *     return a helpful error asking for more context (not silently replace first)
 *  3. applyEditToFile uses () => replace callback to avoid `$` substitution traps
 *  4. Trailing-newline stripping: if old_string doesn't end with \n but the file
 *     has old_string+\n, strip the extra \n from the deletion (ref: utils.ts line 219)
 *  5. isDestructive=true always (file is modified); triggers permission checks
 *  6. File-read state: warn when file hasn't been read this session
 *
 * Why StrReplace over WriteFile for edits:
 *  - Only the changed region is in the model's context → fewer output tokens
 *  - Precise: can't accidentally overwrite unrelated content
 *  - Safer: unambiguous intent — model must show exactly what changes
 */

import { readFileSync, writeFileSync, existsSync } from 'fs'
import { resolve } from 'path'
import { z } from 'zod'
import type { Tool, ToolCallOptions } from './Tool.js'
import type { ToolResult } from '../engine/types.js'

// ── Schema ────────────────────────────────────────────────────────────────────

const InputSchema = z.object({
  file_path: z.string().describe('Absolute or cwd-relative path to the file to edit.'),
  old_string: z
    .string()
    .describe(
      'The exact text to find and replace. Must be unique in the file unless replace_all=true. '
      + 'Include enough surrounding context (≥3 lines) to uniquely identify the location.',
    ),
  new_string: z
    .string()
    .describe(
      'The text to replace old_string with. Use empty string to delete old_string.',
    ),
  replace_all: z
    .boolean()
    .optional()
    .describe(
      'If true, replace every occurrence of old_string. Default false — will error if multiple matches found.',
    ),
})

type Input = z.infer<typeof InputSchema>

// ── Quote normalization (ref: FileEditTool/utils.ts normalizeQuotes) ──────────

const QUOTE_MAP: Record<string, string> = {
  '\u2018': "'",  // left single
  '\u2019': "'",  // right single
  '\u201c': '"',  // left double
  '\u201d': '"',  // right double
  '\u2032': "'",  // prime
  '\u2033': '"',  // double prime
}

function normalizeQuotes(s: string): string {
  return s.replace(/[\u2018\u2019\u201c\u201d\u2032\u2033]/g, c => QUOTE_MAP[c] ?? c)
}

/**
 * Find the exact substring in fileContent that corresponds to searchString,
 * after quote normalization. Returns null if not found.
 *
 * Ref: FileEditTool/utils.ts findActualString
 */
function findActualString(fileContent: string, searchString: string): string | null {
  if (fileContent.includes(searchString)) return searchString

  const normSearch = normalizeQuotes(searchString)
  const normFile = normalizeQuotes(fileContent)
  const idx = normFile.indexOf(normSearch)
  if (idx === -1) return null

  // Return the corresponding slice from the original file
  return fileContent.substring(idx, idx + searchString.length)
}

/**
 * Apply the replacement, using callback form to avoid `$`-substitution bugs.
 * Strips an extra trailing newline if deleting a complete line.
 *
 * Ref: FileEditTool/utils.ts applyEditToFile
 */
function applyEdit(
  original: string,
  oldStr: string,
  newStr: string,
  replaceAll: boolean,
): string {
  const replace = replaceAll
    ? (c: string, s: string, r: string) => c.replaceAll(s, () => r)
    : (c: string, s: string, r: string) => c.replace(s, () => r)

  if (newStr !== '') {
    return replace(original, oldStr, newStr)
  }

  // Deleting: strip trailing newline if the deleted string doesn't end with one
  // but the file has oldStr+\n (i.e. it's a complete line delete)
  const stripNewline = !oldStr.endsWith('\n') && original.includes(oldStr + '\n')
  return stripNewline
    ? replace(original, oldStr + '\n', newStr)
    : replace(original, oldStr, newStr)
}

// ── Session-level read tracker (per-process singleton) ───────────────────────
// Ref: FileEditTool.ts readFileState check for unexpectedly modified files

export const strReplaceReadState = new Map<string, { content: string; mtime: number }>()

// ── Tool definition ───────────────────────────────────────────────────────────

export const StrReplaceTool: Tool<typeof InputSchema> = {
  name: 'StrReplace',
  aliases: ['str_replace', 'edit_file', 'FileEdit'],
  searchHint: 'edit file replace string targeted change',
  inputSchema: InputSchema,
  maxResultSizeChars: 2_000,

  description: (_: Input) =>
    'Replace a specific string in a file. Use this for targeted edits — prefer over WriteFile for modifying existing files.',

  isReadOnly: () => false,
  isDestructive: () => true,

  async call(input: Input, options: ToolCallOptions): Promise<ToolResult> {
    const { cwd, permissionManager } = options
    const absPath = resolve(cwd, input.file_path)

    // ── Permission check ─────────────────────────────────────────────────────
    const denied = await permissionManager.checkPermission({
      toolName: 'StrReplace',
      description: `Edit ${input.file_path}`,
      isDestructive: true,
      isReadOnly: false,
    })
    if (denied) return { output: denied, isError: true }

    // ── File must exist ───────────────────────────────────────────────────────
    if (!existsSync(absPath)) {
      return {
        output: `Error: File not found: ${absPath}\nUse WriteFile to create a new file.`,
        isError: true,
      }
    }

    // ── Read current content ──────────────────────────────────────────────────
    let fileContent: string
    try {
      fileContent = readFileSync(absPath, 'utf-8')
    } catch (err) {
      return { output: `Error reading file: ${err}`, isError: true }
    }

    const replaceAll = input.replace_all ?? false

    // ── Find actual string (quote-normalized) ─────────────────────────────────
    const actualOldStr = findActualString(fileContent, input.old_string)
    if (!actualOldStr) {
      // Helpful diagnostic: show nearby lines if file is small
      const preview = fileContent.length < 2000 ? `\n\nFile content:\n${fileContent}` : ''
      return {
        output: [
          `Error: old_string not found in ${input.file_path}`,
          `String searched for: ${JSON.stringify(input.old_string.slice(0, 200))}`,
          'Tips:',
          '  • Make sure whitespace/indentation matches exactly',
          '  • Include 2–3 lines of context around the change',
          '  • Read the file first with ReadFile if unsure of exact content',
          preview,
        ].join('\n'),
        isError: true,
      }
    }

    // ── Uniqueness check (ref: FileEditTool.ts errorCode 9) ─────────────────
    const matchCount = fileContent.split(actualOldStr).length - 1
    if (matchCount > 1 && !replaceAll) {
      return {
        output: [
          `Error: old_string found ${matchCount} times in ${input.file_path}`,
          'To fix:',
          '  • Add more surrounding context to uniquely identify the location',
          '  • OR set replace_all=true to replace all occurrences',
          `String: ${JSON.stringify(input.old_string.slice(0, 120))}`,
        ].join('\n'),
        isError: true,
      }
    }

    // ── Apply edit ────────────────────────────────────────────────────────────
    // Trigger file history backup BEFORE the write
    await triggerFileHistoryBackup(absPath)

    const updatedContent = applyEdit(fileContent, actualOldStr, input.new_string, replaceAll)

    try {
      writeFileSync(absPath, updatedContent, 'utf-8')
    } catch (err) {
      return { output: `Error writing file: ${err}`, isError: true }
    }

    // Update read state
    strReplaceReadState.set(absPath, { content: updatedContent, mtime: Date.now() })

    // Summary output
    const linesChanged = Math.abs(
      updatedContent.split('\n').length - fileContent.split('\n').length,
    )
    const changeDesc = input.new_string === ''
      ? `Deleted ${matchCount > 1 && replaceAll ? `${matchCount} occurrences of` : ''} old_string`
      : replaceAll
        ? `Replaced ${matchCount} occurrence(s)`
        : 'Replaced 1 occurrence'

    return {
      output: [
        `✓ Edited ${input.file_path}`,
        changeDesc,
        linesChanged > 0 ? `Lines ${linesChanged > 0 ? '+' : ''}${updatedContent.split('\n').length - fileContent.split('\n').length}` : 'No line count change',
      ].join(' · '),
    }
  },
}

// ── FileHistory integration point ─────────────────────────────────────────────
// Populated by FileHistory module after initialization to avoid circular deps

export let triggerFileHistoryBackup: (absPath: string) => Promise<void> = async () => {}

export function setFileHistoryBackupHook(fn: (absPath: string) => Promise<void>): void {
  triggerFileHistoryBackup = fn
}
