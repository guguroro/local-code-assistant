/**
 * Tool type definitions.
 *
 * Design references:
 *  - src/Tool.ts (Tool<Input, Output>, ToolResult<T>, toolMatchesName, findToolByName)
 *
 * Key patterns borrowed:
 *  1. Tool is a plain object type (not class), supporting Zod input schema
 *  2. `isReadOnly` / `isDestructive` flags drive permission decisions
 *  3. `description()` is dynamic — can reflect current input
 *  4. `maxResultSizeChars` caps output size (prevents context overflow)
 *  5. `aliases` for backward-compatible renames
 */

import type { z } from 'zod'
import type { ToolResult } from '../engine/types.js'
import type { PermissionManager } from '../permissions/PermissionManager.js'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type AnyZodObject = z.ZodType<Record<string, any>>

export type ToolCallOptions = {
  cwd: string
  permissionManager: PermissionManager
  /** Abort signal from the current conversation turn */
  signal: AbortSignal
}

export type Tool<Schema extends AnyZodObject = AnyZodObject> = {
  /** Primary tool name as seen by the model */
  readonly name: string
  /** Optional aliases for backward compatibility (ref: Tool.ts aliases) */
  readonly aliases?: string[]
  /** One-line hint for model tool-discovery (ref: Tool.ts searchHint) */
  readonly searchHint?: string
  /** Zod schema describing the tool's input */
  readonly inputSchema: Schema
  /** Human-readable description for the model */
  description(input: z.infer<Schema>): string
  /** Execute the tool and return a result */
  call(
    input: z.infer<Schema>,
    options: ToolCallOptions,
  ): Promise<ToolResult>
  /** True when the tool only reads data (no side effects) */
  isReadOnly(input: z.infer<Schema>): boolean
  /** True when the operation cannot be undone (delete, overwrite, exec) */
  isDestructive?(input: z.infer<Schema>): boolean
  /**
   * Max characters for tool result before truncation warning.
   * Set to Infinity for tools that already self-limit (e.g. ReadFile).
   * Ref: Tool.ts maxResultSizeChars
   */
  readonly maxResultSizeChars: number
}

export type Tools = Tool[]

// ── Helpers (ref: Tool.ts toolMatchesName / findToolByName) ──────────────────

export function toolMatchesName(
  tool: { name: string; aliases?: string[] },
  name: string,
): boolean {
  return tool.name === name || (tool.aliases?.includes(name) ?? false)
}

export function findToolByName(tools: Tools, name: string): Tool | undefined {
  return tools.find(t => toolMatchesName(t, name))
}

/** Build the tool schema array consumed by the Anthropic API */
export function toolsToAPIFormat(tools: Tools): object[] {
  return tools.map(t => ({
    name: t.name,
    description: t.description({} as z.infer<typeof t.inputSchema>),
    input_schema: zodToJSONSchema(t.inputSchema),
  }))
}

function zodToJSONSchema(schema: AnyZodObject): object {
  // Lightweight Zod → JSON Schema converter for the common object + string/number/boolean fields.
  // For production use, swap in `zod-to-json-schema` package.
  const shape = (schema as unknown as { _def?: { shape?: () => Record<string, unknown> } })._def?.shape?.()
  if (!shape) return { type: 'object', properties: {} }

  const properties: Record<string, unknown> = {}
  const required: string[] = []

  for (const [key, val] of Object.entries(shape)) {
    const field = val as { _def?: { typeName?: string; innerType?: { _def?: { typeName?: string } }; description?: string } }
    const typeName = field._def?.typeName ?? ''
    const isOptional = typeName === 'ZodOptional'
    const inner = isOptional ? field._def?.innerType?._def?.typeName : typeName

    const typeMap: Record<string, string> = {
      ZodString: 'string',
      ZodNumber: 'number',
      ZodBoolean: 'boolean',
    }

    properties[key] = {
      type: typeMap[inner ?? ''] ?? 'string',
      description: field._def?.description ?? '',
    }

    if (!isOptional) required.push(key)
  }

  return { type: 'object', properties, required }
}
