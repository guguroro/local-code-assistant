/**
 * TaskManager — lifecycle management for background tasks.
 *
 * Design references:
 *  - src/Task.ts  (TaskType, TaskStatus, isTerminalTaskStatus, generateTaskId)
 *  - src/tasks.ts (task registry)
 *
 * Key patterns borrowed:
 *  1. Typed task kinds with ID prefixes (bash=b, agent=a, etc.)
 *  2. isTerminalTaskStatus() — guards against injecting into dead tasks
 *  3. ID generation: prefix + 8 random base-36 chars (brute-force symlink protection)
 *  4. Output appended to an in-memory buffer (simplified from disk output in original)
 */

import { randomBytes } from 'crypto'
import chalk from 'chalk'

// ── Task types (ref: Task.ts TaskType) ───────────────────────────────────────

export type TaskType = 'bash' | 'agent' | 'workflow'

// ── Task statuses (ref: Task.ts TaskStatus) ──────────────────────────────────

export type TaskStatus = 'pending' | 'running' | 'completed' | 'failed' | 'killed'

/** True when a task will not transition further. Ref: Task.ts isTerminalTaskStatus */
export function isTerminalStatus(status: TaskStatus): boolean {
  return status === 'completed' || status === 'failed' || status === 'killed'
}

// ── Task ID generation (ref: Task.ts generateTaskId) ─────────────────────────

const PREFIXES: Record<TaskType, string> = {
  bash: 'b',
  agent: 'a',
  workflow: 'w',
}

const ALPHABET = '0123456789abcdefghijklmnopqrstuvwxyz'

/**
 * Generates a task ID with a type prefix + 8 random base-36 chars.
 * 36^8 ≈ 2.8 trillion combinations — brute-force symlink attack resistant.
 * Ref: Task.ts comment "sufficient to resist brute-force symlink attacks"
 */
export function generateTaskId(type: TaskType): string {
  const prefix = PREFIXES[type]
  const bytes = randomBytes(8)
  let id = prefix
  for (let i = 0; i < 8; i++) {
    id += ALPHABET[bytes[i]! % ALPHABET.length]
  }
  return id
}

// ── Task state ────────────────────────────────────────────────────────────────

export type TaskState = {
  id: string
  type: TaskType
  status: TaskStatus
  description: string
  startTime: number
  endTime?: number
  output: string[]
  error?: string
  /** Abort controller for cancelling the task */
  abortController: AbortController
}

// ── Task Manager ──────────────────────────────────────────────────────────────

export class TaskManager {
  private tasks = new Map<string, TaskState>()

  create(type: TaskType, description: string): TaskState {
    const id = generateTaskId(type)
    const state: TaskState = {
      id,
      type,
      status: 'pending',
      description,
      startTime: Date.now(),
      output: [],
      abortController: new AbortController(),
    }
    this.tasks.set(id, state)
    return state
  }

  get(id: string): TaskState | undefined {
    return this.tasks.get(id)
  }

  getAll(): TaskState[] {
    return Array.from(this.tasks.values())
  }

  getActive(): TaskState[] {
    return this.getAll().filter(t => !isTerminalStatus(t.status))
  }

  start(id: string): void {
    const task = this.tasks.get(id)
    if (task && task.status === 'pending') {
      task.status = 'running'
    }
  }

  appendOutput(id: string, line: string): void {
    this.tasks.get(id)?.output.push(line)
  }

  complete(id: string): void {
    const task = this.tasks.get(id)
    if (task && !isTerminalStatus(task.status)) {
      task.status = 'completed'
      task.endTime = Date.now()
    }
  }

  fail(id: string, error: string): void {
    const task = this.tasks.get(id)
    if (task && !isTerminalStatus(task.status)) {
      task.status = 'failed'
      task.endTime = Date.now()
      task.error = error
    }
  }

  /**
   * Kill a running task.
   * Ref: Task.ts kill() method — all implementations use only setAppState.
   */
  kill(id: string): void {
    const task = this.tasks.get(id)
    if (task && !isTerminalStatus(task.status)) {
      task.abortController.abort()
      task.status = 'killed'
      task.endTime = Date.now()
    }
  }

  killAll(): void {
    for (const task of this.getActive()) {
      this.kill(task.id)
    }
  }

  printStatus(): void {
    const active = this.getActive()
    if (active.length === 0) return
    console.log(chalk.gray(`\n  Active tasks (${active.length}):`))
    for (const t of active) {
      const elapsed = ((Date.now() - t.startTime) / 1000).toFixed(1)
      console.log(chalk.gray(`    [${t.id}] ${t.description} — ${t.status} (${elapsed}s)`))
    }
  }
}
