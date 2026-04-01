/**
 * Minimal structured logger with diagnostic-safe (no PII) mode.
 *
 * Ref: src/utils/log.ts, src/utils/diagLogs.ts
 */

import chalk from 'chalk'

type LogLevel = 'debug' | 'info' | 'warn' | 'error'

let debugEnabled = false

export function enableDebug(): void {
  debugEnabled = true
}

export function logDebug(msg: string, data?: Record<string, unknown>): void {
  if (!debugEnabled) return
  const suffix = data ? ` ${JSON.stringify(data)}` : ''
  console.log(chalk.gray(`[debug] ${msg}${suffix}`))
}

export function logInfo(msg: string): void {
  console.log(chalk.blue(`ℹ  ${msg}`))
}

export function logWarn(msg: string): void {
  console.warn(chalk.yellow(`⚠  ${msg}`))
}

export function logError(msg: string | unknown): void {
  const text = msg instanceof Error ? msg.message : String(msg)
  console.error(chalk.red(`✗  ${text}`))
}

export function logSuccess(msg: string): void {
  console.log(chalk.green(`✓  ${msg}`))
}

/** Diagnostic log that explicitly contains no PII — safe to ship in telemetry */
export function logDiagnostic(
  level: LogLevel,
  event: string,
  data?: Record<string, unknown>,
): void {
  if (!debugEnabled) return
  const suffix = data ? ` ${JSON.stringify(data)}` : ''
  const color = level === 'error' ? chalk.red : chalk.gray
  console.log(color(`[diag:${level}] ${event}${suffix}`))
}
