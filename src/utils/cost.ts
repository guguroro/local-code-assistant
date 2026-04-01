/**
 * Cost tracking for API usage.
 *
 * Design references:
 *  - src/cost-tracker.ts (updateUsage, getTotalCost, formatCost)
 *  - src/utils/modelCost.ts (calculateUSDCost)
 */

import chalk from 'chalk'
import type { CostRecord, TokenUsage } from '../engine/types.js'

// Approximate pricing per 1M tokens (as of early 2025)
const MODEL_PRICES: Record<string, { input: number; output: number; cacheRead: number; cacheWrite: number }> = {
  'claude-opus-4-5':        { input: 15.0,  output: 75.0,  cacheRead: 1.5,  cacheWrite: 18.75 },
  'claude-sonnet-4-5':      { input: 3.0,   output: 15.0,  cacheRead: 0.3,  cacheWrite: 3.75  },
  'claude-haiku-3-5':       { input: 0.8,   output: 4.0,   cacheRead: 0.08, cacheWrite: 1.0   },
  'claude-3-5-sonnet-20241022': { input: 3.0, output: 15.0, cacheRead: 0.3, cacheWrite: 3.75  },
  'claude-3-5-haiku-20241022':  { input: 0.8, output: 4.0,  cacheRead: 0.08, cacheWrite: 1.0  },
}

export function calculateCostUSD(model: string, usage: TokenUsage): number {
  const normalizedModel = model.replace(/-\d{8}$/, '')
  const prices = MODEL_PRICES[model] ?? MODEL_PRICES[normalizedModel]
  if (!prices) return 0

  return (
    (usage.inputTokens / 1_000_000) * prices.input +
    (usage.outputTokens / 1_000_000) * prices.output +
    (usage.cacheReadTokens / 1_000_000) * prices.cacheRead +
    (usage.cacheWriteTokens / 1_000_000) * prices.cacheWrite
  )
}

export function formatCostSummary(records: CostRecord[]): string {
  if (records.length === 0) return ''

  const total = records.reduce((sum, r) => sum + r.costUSD, 0)
  const totalIn = records.reduce((sum, r) => sum + r.usage.inputTokens, 0)
  const totalOut = records.reduce((sum, r) => sum + r.usage.outputTokens, 0)
  const totalCacheRead = records.reduce((sum, r) => sum + r.usage.cacheReadTokens, 0)

  const parts = [
    chalk.gray(`${totalIn.toLocaleString()} input`),
    chalk.gray(`${totalOut.toLocaleString()} output`),
  ]
  if (totalCacheRead > 0) {
    parts.push(chalk.gray(`${totalCacheRead.toLocaleString()} cache_read`))
  }
  parts.push(chalk.yellow(`$${total.toFixed(4)}`))

  return parts.join(' · ')
}
