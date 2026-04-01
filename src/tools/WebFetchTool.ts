/**
 * WebFetchTool — fetch and extract content from a URL.
 *
 * Design references:
 *  - src/tools/WebFetchTool/utils.ts  (getURLMarkdownContent, validateURL,
 *                                      size limits, timeout, HTML→text)
 *  - src/tools/WebFetchTool/WebFetchTool.ts (maxResultSizeChars: 100_000)
 *
 * Key patterns borrowed:
 *  1. URL validation: reject non-http/https, localhost, private IP ranges
 *     (ref: validateURL + domain blocklist check)
 *  2. Timeout: FETCH_TIMEOUT_MS = 30s
 *  3. Content-length guard: reject responses > 5MB before download
 *  4. HTML → plain text extraction (simplified — strip tags + decode entities)
 *  5. Output cap: MAX_MARKDOWN_LENGTH = 50,000 chars
 *  6. Permission: domain-level ask/allow/deny (ref: domain:${hostname} rule)
 *
 * Simplifications vs Claude Code:
 *  - No Turndown markdown conversion (avoids heavy dep); uses simple HTML stripper
 *  - No LRU response cache
 *  - No Anthropic domain blocklist preflight
 *  - Uses built-in fetch (Node 18+) instead of axios
 */

import { z } from 'zod'
import type { Tool, ToolCallOptions } from './Tool.js'
import type { ToolResult } from '../engine/types.js'

// ── Constants (ref: WebFetchTool/utils.ts) ────────────────────────────────────
const FETCH_TIMEOUT_MS = 30_000
const MAX_CONTENT_BYTES = 5 * 1024 * 1024  // 5 MB
const MAX_OUTPUT_CHARS = 50_000

// ── Schema ────────────────────────────────────────────────────────────────────

const InputSchema = z.object({
  url: z.string().describe('The URL to fetch. Must be http:// or https://.'),
  max_chars: z
    .number()
    .optional()
    .describe(`Max characters to return (default ${MAX_OUTPUT_CHARS}).`),
})

type Input = z.infer<typeof InputSchema>

// ── URL validation ────────────────────────────────────────────────────────────

/**
 * Block SSRF targets: localhost, private IP ranges, link-local.
 * Ref: WebFetchTool/utils.ts validateURL + private IP check
 */
function validateURL(url: string): { ok: true; parsed: URL } | { ok: false; error: string } {
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return { ok: false, error: `Invalid URL: ${url}` }
  }

  if (!['http:', 'https:'].includes(parsed.protocol)) {
    return { ok: false, error: `Only http/https URLs are supported. Got: ${parsed.protocol}` }
  }

  const host = parsed.hostname.toLowerCase()

  // Reject localhost / loopback
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') {
    return { ok: false, error: 'Fetching localhost is not allowed (SSRF prevention)' }
  }

  // Reject private IPv4 ranges (ref: WebFetchTool validateURL private IP check)
  const ipv4 = host.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/)
  if (ipv4) {
    const [, a, b] = ipv4.map(Number)
    if (a === 10) return { ok: false, error: 'Private IP range not allowed' }
    if (a === 172 && b !== undefined && b >= 16 && b <= 31) return { ok: false, error: 'Private IP range not allowed' }
    if (a === 192 && b === 168) return { ok: false, error: 'Private IP range not allowed' }
    if (a === 169 && b === 254) return { ok: false, error: 'Link-local IP not allowed' }
  }

  return { ok: true, parsed }
}

// ── HTML → plain text ─────────────────────────────────────────────────────────

function htmlToText(html: string): string {
  return html
    // Remove <script> and <style> blocks entirely
    .replace(/<script[\s\S]*?<\/script>/gi, '')
    .replace(/<style[\s\S]*?<\/style>/gi, '')
    // Convert block elements to newlines
    .replace(/<\/?(p|div|br|h[1-6]|li|tr|blockquote|pre|hr)[^>]*>/gi, '\n')
    // Strip remaining tags
    .replace(/<[^>]+>/g, '')
    // Decode common HTML entities
    .replace(/&amp;/g, '&')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&nbsp;/g, ' ')
    .replace(/&#x([0-9a-f]+);/gi, (_, hex) => String.fromCodePoint(parseInt(hex, 16)))
    .replace(/&#(\d+);/g, (_, dec) => String.fromCodePoint(parseInt(dec, 10)))
    // Collapse whitespace
    .replace(/[ \t]+/g, ' ')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

// ── Tool ──────────────────────────────────────────────────────────────────────

export const WebFetchTool: Tool<typeof InputSchema> = {
  name: 'WebFetch',
  aliases: ['web_fetch', 'fetch_url'],
  searchHint: 'fetch url web page content http request documentation',
  inputSchema: InputSchema,
  maxResultSizeChars: MAX_OUTPUT_CHARS,

  description: (input: Input) => `Fetch ${input.url}`,

  isReadOnly: () => true,
  isDestructive: () => false,

  async call(input: Input, options: ToolCallOptions): Promise<ToolResult> {
    const { permissionManager } = options
    const maxChars = input.max_chars ?? MAX_OUTPUT_CHARS

    // ── Validate URL ──────────────────────────────────────────────────────────
    const validation = validateURL(input.url)
    if (!validation.ok) return { output: `Error: ${validation.error}`, isError: true }
    const { parsed } = validation

    // ── Permission: domain-level ──────────────────────────────────────────────
    const denied = await permissionManager.checkPermission({
      toolName: 'WebFetch',
      description: `Fetch ${parsed.hostname}`,
      isDestructive: false,
      isReadOnly: true,
    })
    if (denied) return { output: denied, isError: true }

    // ── Fetch with timeout ────────────────────────────────────────────────────
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)

    let resp: Response
    try {
      resp = await fetch(input.url, {
        signal: controller.signal,
        headers: {
          'User-Agent': 'Mozilla/5.0 (compatible; CodeAssistant/1.0)',
          Accept: 'text/html,text/plain,application/json,*/*',
        },
        redirect: 'follow',
      })
    } catch (err: unknown) {
      clearTimeout(timer)
      const e = err as { name?: string; message?: string }
      if (e.name === 'AbortError') return { output: `Error: Fetch timed out after ${FETCH_TIMEOUT_MS / 1000}s`, isError: true }
      return { output: `Error fetching URL: ${e.message ?? err}`, isError: true }
    } finally {
      clearTimeout(timer)
    }

    if (!resp.ok) {
      return { output: `Error: HTTP ${resp.status} ${resp.statusText} — ${input.url}`, isError: true }
    }

    // ── Content-length guard ───────────────────────────────────────────────────
    const contentLength = parseInt(resp.headers.get('content-length') ?? '0', 10)
    if (contentLength > MAX_CONTENT_BYTES) {
      return { output: `Error: Content too large (${(contentLength / 1024 / 1024).toFixed(1)}MB > 5MB limit)`, isError: true }
    }

    // ── Read body ─────────────────────────────────────────────────────────────
    const contentType = resp.headers.get('content-type') ?? ''
    const rawText = await resp.text()

    // ── Process content ───────────────────────────────────────────────────────
    let content: string
    if (contentType.includes('text/html')) {
      content = htmlToText(rawText)
    } else if (contentType.includes('application/json')) {
      try {
        content = JSON.stringify(JSON.parse(rawText), null, 2)
      } catch {
        content = rawText
      }
    } else {
      content = rawText
    }

    // ── Cap output ─────────────────────────────────────────────────────────────
    const truncated = content.length > maxChars
    const output = truncated ? content.slice(0, maxChars) + `\n\n…(truncated — ${content.length.toLocaleString()} total chars)` : content

    return {
      output: `[${resp.status} ${resp.url}]\n\n${output}`,
    }
  },
}
