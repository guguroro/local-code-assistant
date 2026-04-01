/**
 * withRetry — exponential backoff with jitter for API calls.
 *
 * Design references:
 *  - src/services/api/withRetry.ts
 *    (DEFAULT_MAX_RETRIES, BASE_DELAY_MS, getRetryDelay, shouldRetry,
 *     isTransientCapacityError, Retry-After header parsing)
 *
 * Key patterns borrowed:
 *  1. Retry-After header: if present, wait that many seconds (ref: withRetry.ts L47-55)
 *  2. Exponential backoff: min(BASE * 2^attempt, MAX_DELAY) (ref: getRetryDelay)
 *  3. Jitter: up to 25% random offset to spread thundering herd (ref: withRetry.ts L59)
 *  4. Transient errors: 429, 503, 529 ("overloaded"), ECONNRESET, ETIMEDOUT
 *  5. Max retries: 6 (Claude Code uses 10; we use 6 for interactive feel)
 *  6. Log on retry so user can see what's happening
 */

import chalk from 'chalk'

const BASE_DELAY_MS = 500
const MAX_DELAY_MS = 30_000
const DEFAULT_MAX_RETRIES = parseInt(process.env['API_MAX_RETRIES'] ?? '6', 10)

// ── Error classification ──────────────────────────────────────────────────────

type RetryableError = {
  status?: number
  statusCode?: number
  code?: string
  message?: string
  headers?: Record<string, string | string[] | undefined>
}

/**
 * Decide if the error is transient and worth retrying.
 * Ref: withRetry.ts shouldRetry + isTransientCapacityError
 */
export function isRetryableError(err: unknown): boolean {
  const e = err as RetryableError
  const status = e.status ?? e.statusCode ?? 0

  // HTTP rate-limit / server overload / service unavailable
  if (status === 429 || status === 503 || status === 529) return true

  // Network-level transient errors
  const code = e.code ?? ''
  if (['ECONNRESET', 'ETIMEDOUT', 'ECONNABORTED', 'ENOTFOUND'].includes(code)) return true

  // Anthropic "overloaded_error" in message
  const msg = e.message ?? ''
  if (msg.includes('overloaded') || msg.includes('rate_limit') || msg.includes('timeout')) return true

  return false
}

/**
 * Calculate how long to wait before next attempt.
 * Ref: withRetry.ts getRetryDelay
 */
export function getRetryDelay(attempt: number, err: unknown): number {
  // Honour Retry-After header if present (ref: withRetry.ts L47-55)
  const e = err as RetryableError
  const retryAfter = e.headers?.['retry-after']
  if (retryAfter) {
    const seconds = parseFloat(String(retryAfter))
    if (!isNaN(seconds) && seconds > 0) {
      return Math.min(seconds * 1000, MAX_DELAY_MS)
    }
  }

  // Exponential backoff: BASE * 2^(attempt-1) capped at MAX_DELAY
  const base = Math.min(BASE_DELAY_MS * Math.pow(2, attempt - 1), MAX_DELAY_MS)
  // Jitter: ±25% (ref: withRetry.ts line 59)
  const jitter = base * 0.25 * (Math.random() * 2 - 1)
  return Math.round(base + jitter)
}

// ── Main wrapper ──────────────────────────────────────────────────────────────

/**
 * Execute an async function with automatic retries on transient errors.
 *
 * Usage:
 *   const result = await withRetry(() => provider.chat(system, msgs, tools))
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  options: {
    maxRetries?: number
    label?: string
    signal?: AbortSignal
  } = {},
): Promise<T> {
  const maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES
  let lastErr: unknown

  for (let attempt = 1; attempt <= maxRetries + 1; attempt++) {
    if (options.signal?.aborted) throw new Error('AbortError')

    try {
      return await fn()
    } catch (err) {
      lastErr = err

      if (options.signal?.aborted) throw err
      if (!isRetryableError(err)) throw err
      if (attempt > maxRetries) break

      const delayMs = getRetryDelay(attempt, err)
      const e = err as RetryableError
      const status = e.status ?? e.statusCode ?? '?'
      const label = options.label ? `[${options.label}] ` : ''

      process.stdout.write(
        chalk.yellow(
          `\n  ↻ ${label}HTTP ${status} — retrying in ${(delayMs / 1000).toFixed(1)}s `
          + `(attempt ${attempt}/${maxRetries})...\n`,
        ),
      )

      await sleep(delayMs, options.signal)
    }
  }

  throw lastErr
}

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(resolve, ms)
    signal?.addEventListener('abort', () => {
      clearTimeout(timer)
      reject(new Error('AbortError'))
    }, { once: true })
  })
}
