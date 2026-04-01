/**
 * ContextCompactor — automatic context window compression.
 *
 * Design references:
 *  - src/services/compact/grouping.ts     (groupMessagesByApiRound)
 *  - src/services/compact/compact.ts      (compactConversation, streamCompactSummary)
 *  - src/services/compact/autoCompact.ts  (shouldAutoCompact, autoCompactIfNeeded)
 *  - src/services/compact/microCompact.ts (estimateMessageTokens)
 *
 * Algorithm:
 *  1. Group the session history into "API rounds" (ref: groupMessagesByApiRound)
 *     A round = one user prompt → all assistant turns + tool calls → until next user
 *  2. Estimate total tokens (chars / 3.5 — conservative estimate used by Claude Code)
 *  3. When total > COMPACT_THRESHOLD: keep the N most-recent rounds intact,
 *     ask the LLM to summarize all older rounds in one call
 *  4. Replace older rounds with a boundary marker message + summary message
 *     (same structure as Claude Code's compactConversation output)
 *  5. The QueryEngine replaces session.messages with the compacted array
 */

import chalk from 'chalk'
import type { Message, MessageContent } from '../engine/types.js'
import type { LLMProvider } from '../providers/types.js'

// ── Thresholds ────────────────────────────────────────────────────────────────

/** Trigger compaction when estimated tokens exceed this */
const COMPACT_THRESHOLD = parseInt(
  process.env['COMPACT_THRESHOLD'] ?? '60000',
  10,
)

/** Always keep this many most-recent rounds intact after compaction */
const KEEP_RECENT_ROUNDS = parseInt(
  process.env['COMPACT_KEEP_ROUNDS'] ?? '6',
  10,
)

/** Rough chars-per-token ratio (Claude Code uses similar conservative estimate) */
const CHARS_PER_TOKEN = 3.5

// ── API-round grouping (ref: grouping.ts groupMessagesByApiRound) ─────────────

/**
 * Split message history into "API rounds".
 *
 * A new round begins whenever we see a fresh user message that is NOT
 * a tool-result turn. This is a simplified version of Claude Code's
 * groupMessagesByApiRound() (which keys on assistant message IDs).
 * Our messages don't carry IDs, so we key on role transitions:
 *   user(text) → [assistant + tool cycles] → user(text) → ...
 */
export function groupMessagesByRound(messages: Message[]): Message[][] {
  const rounds: Message[][] = []
  let current: Message[] = []

  for (const msg of messages) {
    const isUserText = msg.role === 'user' && isTextMessage(msg)
    const isNewRoundStart = isUserText && current.length > 0

    if (isNewRoundStart) {
      rounds.push(current)
      current = [msg]
    } else {
      current.push(msg)
    }
  }
  if (current.length > 0) rounds.push(current)
  return rounds
}

function isTextMessage(msg: Message): boolean {
  if (typeof msg.content === 'string') return true
  const blocks = msg.content as MessageContent[]
  return blocks.every(b => b.type !== 'tool_result')
}

// ── Token estimation (ref: microCompact.ts estimateMessageTokens) ─────────────

export function estimateTokens(messages: Message[]): number {
  let chars = 0
  for (const msg of messages) {
    if (typeof msg.content === 'string') {
      chars += msg.content.length
    } else {
      for (const block of msg.content as MessageContent[]) {
        if ('text' in block) chars += block.text.length
        else if ('content' in block) chars += String(block.content).length
      }
    }
  }
  return Math.ceil(chars / CHARS_PER_TOKEN)
}

// ── Compact result ────────────────────────────────────────────────────────────

export type CompactionResult = {
  compacted: boolean
  messages: Message[]
  /** Rounds that were summarized */
  summarizedRounds: number
  /** Token count before compaction */
  tokensBefore: number
  /** Token count after compaction */
  tokensAfter: number
  summary: string
}

// ── System prompt for summarization (ref: compact/prompt.ts) ─────────────────

const COMPACT_SYSTEM_PROMPT = `You are a precise conversation summarizer.
Your task: summarize a multi-turn coding conversation into a concise, structured summary.

The summary MUST include:
1. What was the original user goal/task
2. What tools were called and what key results were found
3. What files were read, written, or modified (with paths)
4. What decisions or conclusions were reached
5. What the current state is (what is done, what is pending)

Format your summary as Markdown with clear sections.
Be specific about file paths and code facts — the AI continuing this conversation
needs concrete details to keep working correctly.
Keep the summary under 800 words.`

// ── Main compaction function ──────────────────────────────────────────────────

/**
 * Compact the message history if it exceeds the token threshold.
 *
 * Ref: autoCompact.ts autoCompactIfNeeded()
 *
 * Strategy:
 *  1. Estimate total tokens
 *  2. Skip if under threshold
 *  3. Group into rounds; keep KEEP_RECENT_ROUNDS at the end
 *  4. Ask the LLM to summarize the older rounds
 *  5. Build the new message array: [boundary_msg, summary_msg, ...recent_rounds]
 */
export async function compactIfNeeded(
  messages: Message[],
  provider: LLMProvider,
  model: string,
): Promise<CompactionResult> {
  const tokensBefore = estimateTokens(messages)

  if (tokensBefore < COMPACT_THRESHOLD) {
    return { compacted: false, messages, summarizedRounds: 0, tokensBefore, tokensAfter: tokensBefore, summary: '' }
  }

  const rounds = groupMessagesByRound(messages)
  if (rounds.length <= KEEP_RECENT_ROUNDS + 1) {
    // Not enough rounds to compact meaningfully
    return { compacted: false, messages, summarizedRounds: 0, tokensBefore, tokensAfter: tokensBefore, summary: '' }
  }

  const roundsToSummarize = rounds.slice(0, rounds.length - KEEP_RECENT_ROUNDS)
  const recentRounds = rounds.slice(rounds.length - KEEP_RECENT_ROUNDS)
  const messagesToSummarize = roundsToSummarize.flat()

  process.stdout.write(chalk.gray('\n  ⊙ Context approaching limit — compressing older rounds...'))

  // Build a readable transcript of messages to summarize
  const transcript = buildTranscript(messagesToSummarize)

  let summary: string
  try {
    const resp = await provider.chat(
      COMPACT_SYSTEM_PROMPT,
      [{ role: 'user', content: `Summarize this coding conversation:\n\n${transcript}` }],
      [], // no tools for summarization
    )
    summary = resp.text || 'Summary unavailable.'
  } catch (err) {
    process.stdout.write(chalk.yellow(' failed, keeping full history\n'))
    return { compacted: false, messages, summarizedRounds: 0, tokensBefore, tokensAfter: tokensBefore, summary: '' }
  }

  // Build compacted message array (ref: compact.ts boundary + summary messages)
  const boundaryMessage: Message = {
    role: 'user',
    content: `[COMPACT_BOUNDARY: ${roundsToSummarize.length} earlier rounds have been summarized below to save context space]`,
  }
  const summaryMessage: Message = {
    role: 'assistant',
    content: `## Summary of earlier conversation\n\n${summary}`,
  }

  const compactedMessages: Message[] = [
    boundaryMessage,
    summaryMessage,
    ...recentRounds.flat(),
  ]

  const tokensAfter = estimateTokens(compactedMessages)
  process.stdout.write(
    chalk.gray(` done  (${tokensBefore.toLocaleString()} → ${tokensAfter.toLocaleString()} tokens, `
      + `${roundsToSummarize.length} rounds summarized)\n`),
  )

  return {
    compacted: true,
    messages: compactedMessages,
    summarizedRounds: roundsToSummarize.length,
    tokensBefore,
    tokensAfter,
    summary,
  }
}

// ── Transcript builder ────────────────────────────────────────────────────────

function buildTranscript(messages: Message[]): string {
  const lines: string[] = []
  for (const msg of messages) {
    const role = msg.role.toUpperCase()
    if (typeof msg.content === 'string') {
      lines.push(`${role}: ${msg.content.slice(0, 2000)}`)
    } else {
      for (const block of msg.content as MessageContent[]) {
        if (block.type === 'text') {
          lines.push(`${role}: ${block.text.slice(0, 2000)}`)
        } else if (block.type === 'tool_use') {
          const inputStr = JSON.stringify(block.input).slice(0, 300)
          lines.push(`TOOL_CALL(${block.name}): ${inputStr}`)
        } else if (block.type === 'tool_result') {
          lines.push(`TOOL_RESULT: ${block.content.slice(0, 500)}`)
        }
      }
    }
  }
  return lines.join('\n')
}
