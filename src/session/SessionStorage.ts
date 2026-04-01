/**
 * SessionStorage — persist and restore conversation sessions.
 *
 * Design references:
 *  - src/utils/sessionStorage.ts (recordTranscript, flushSessionStorage, loadTranscriptFromFile)
 *  - src/history.ts (addToHistory)
 *
 * Key patterns:
 *  1. Each session = one JSON file named by session ID
 *  2. Sessions directory lives in ~/.local-code-assistant/sessions
 *  3. Auto-generate a human-readable title from the first user message
 *  4. Flush on exit to avoid data loss
 */

import { readFileSync, writeFileSync, mkdirSync, readdirSync, existsSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import { randomUUID } from 'crypto'
import type { Session, Message } from '../engine/types.js'

function getSessionDir(): string {
  return (
    process.env['SESSION_DIR'] ??
    join(homedir(), '.local-code-assistant', 'sessions')
  )
}

function ensureSessionDir(): string {
  const dir = getSessionDir()
  mkdirSync(dir, { recursive: true })
  return dir
}

export function createSession(cwd: string, model: string): Session {
  return {
    id: randomUUID(),
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    title: 'New session',
    messages: [],
    cwd,
    model,
  }
}

export function saveSession(session: Session): void {
  const dir = ensureSessionDir()
  const filePath = join(dir, `${session.id}.json`)
  session.updatedAt = new Date().toISOString()

  // Auto-generate title from first user message (ref: cacheSessionTitle pattern)
  if (session.title === 'New session' && session.messages.length > 0) {
    const firstUser = session.messages.find(m => m.role === 'user')
    if (firstUser) {
      const text =
        typeof firstUser.content === 'string'
          ? firstUser.content
          : firstUser.content
              .filter(c => c.type === 'text')
              .map(c => ('text' in c ? c.text : ''))
              .join(' ')
      session.title = text.slice(0, 60).replace(/\n/g, ' ') + (text.length > 60 ? '…' : '')
    }
  }

  writeFileSync(filePath, JSON.stringify(session, null, 2), 'utf-8')
}

export function loadSession(sessionId: string): Session | null {
  const filePath = join(getSessionDir(), `${sessionId}.json`)
  if (!existsSync(filePath)) return null
  try {
    return JSON.parse(readFileSync(filePath, 'utf-8')) as Session
  } catch {
    return null
  }
}

export function listSessions(): Session[] {
  const dir = getSessionDir()
  if (!existsSync(dir)) return []

  return readdirSync(dir)
    .filter(f => f.endsWith('.json'))
    .map(f => {
      try {
        return JSON.parse(readFileSync(join(dir, f), 'utf-8')) as Session
      } catch {
        return null
      }
    })
    .filter((s): s is Session => s !== null)
    .sort(
      (a, b) =>
        new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
    )
}

export function appendMessage(session: Session, message: Message): void {
  session.messages.push(message)
}

export function getSessionSummary(session: Session): string {
  const date = new Date(session.updatedAt).toLocaleDateString()
  const turns = Math.floor(session.messages.length / 2)
  return `[${date}] ${session.title} (${turns} turns)`
}
