/**
 * FileHistory — file snapshot and undo system.
 *
 * Design references:
 *  - src/utils/fileHistory.ts  (createBackup, fileHistoryTrackEdit,
 *                               fileHistoryMakeSnapshot, fileHistoryRewind,
 *                               applySnapshot, getBackupFileName, MAX_SNAPSHOTS)
 *
 * Key patterns borrowed from Claude Code:
 *  1. Backup naming: sha256(absPath).slice(0,16)@v<version>
 *     → deterministic per file, collision-resistant (ref: getBackupFileName)
 *  2. Lazy mkdir: try copyFile first, create dir on ENOENT
 *     (ref: fileHistory.ts createBackup)
 *  3. "null backup" for new files: backupFileName=null means file didn't exist
 *     → undo deletes the file (ref: applySnapshot)
 *  4. MAX_SNAPSHOTS cap: prevent unbounded disk growth
 *  5. Snapshot per message turn, not per file write
 *     → multiple file edits in one turn share a snapshot (ref: makeSnapshot)
 *
 * Simplified vs Claude Code:
 *  - No async state machine with updateFileHistoryState callbacks
 *    (Claude Code uses React-like state to be safe across concurrent React renders)
 *  - We use a simple in-memory array + mutex-like pending guard
 *  - No VS Code LSP notification
 */

import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  unlinkSync,
  writeFileSync,
} from 'fs'
import { statSync } from 'fs'
import { createHash } from 'crypto'
import { dirname, join } from 'path'
import { homedir } from 'os'
import chalk from 'chalk'

// ── Constants (ref: fileHistory.ts MAX_SNAPSHOTS) ─────────────────────────────
const MAX_SNAPSHOTS = 50

// ── Types ─────────────────────────────────────────────────────────────────────

type FileBackup = {
  /** sha256-based filename, or null if file didn't exist at backup time */
  backupFileName: string | null
  version: number
  backupTime: Date
}

type Snapshot = {
  /** User-visible turn label */
  label: string
  createdAt: Date
  /** map from abs path → backup */
  files: Map<string, FileBackup>
}

// ── FileHistory class ─────────────────────────────────────────────────────────

export class FileHistory {
  private snapshots: Snapshot[] = []
  private backupDir: string
  private currentSnapshot: Snapshot

  constructor(sessionId: string) {
    this.backupDir = join(
      homedir(),
      '.local-code-assistant',
      'file-history',
      sessionId.slice(0, 12),
    )
    mkdirSync(this.backupDir, { recursive: true })
    this.currentSnapshot = this.freshSnapshot('(initial)')
    this.snapshots.push(this.currentSnapshot)
  }

  private freshSnapshot(label: string): Snapshot {
    return { label, createdAt: new Date(), files: new Map() }
  }

  // ── Backup file before first edit in this snapshot ─────────────────────────
  /**
   * Call BEFORE writing/editing a file.
   * Ref: fileHistoryTrackEdit — only backs up once per file per snapshot
   * to preserve the "pre-edit" state (not post-edit).
   */
  async trackEdit(absPath: string): Promise<void> {
    if (this.currentSnapshot.files.has(absPath)) return // already tracked

    const backup = await this.createBackup(absPath)
    this.currentSnapshot.files.set(absPath, backup)
  }

  // ── Seal the current snapshot and start a new one ─────────────────────────
  /**
   * Call at the end of each agent turn (after all tool calls in that turn).
   * Ref: fileHistoryMakeSnapshot
   */
  makeSnapshot(label: string): void {
    if (this.currentSnapshot.files.size === 0) {
      // No edits this turn — reuse current snapshot label, don't push
      this.currentSnapshot.label = label
      return
    }

    const next = this.freshSnapshot(label)
    this.snapshots.push(next)
    this.currentSnapshot = next

    // Cap to MAX_SNAPSHOTS (ref: fileHistory.ts array truncation)
    if (this.snapshots.length > MAX_SNAPSHOTS) {
      this.snapshots.shift()
    }
  }

  // ── Undo: restore last snapshot ───────────────────────────────────────────
  /**
   * Revert all files tracked in the most-recently-sealed snapshot.
   * Ref: fileHistoryRewind + applySnapshot
   */
  async undo(): Promise<{ restored: string[]; errors: string[] }> {
    // Find the last snapshot with actual file changes
    let target: Snapshot | undefined
    for (let i = this.snapshots.length - 1; i >= 0; i--) {
      const s = this.snapshots[i]!
      if (s !== this.currentSnapshot && s.files.size > 0) {
        target = s
        break
      }
    }

    if (!target) {
      return { restored: [], errors: ['No snapshots to undo'] }
    }

    return this.applySnapshot(target)
  }

  // ── List snapshots for /history command ───────────────────────────────────
  listSnapshots(): Array<{ label: string; files: string[]; age: string }> {
    const now = Date.now()
    return this.snapshots
      .filter(s => s.files.size > 0)
      .slice(-10)
      .map(s => ({
        label: s.label,
        files: Array.from(s.files.keys()),
        age: formatAge(now - s.createdAt.getTime()),
      }))
  }

  // ── Internal: apply a snapshot (restore files) ────────────────────────────
  private async applySnapshot(
    snapshot: Snapshot,
  ): Promise<{ restored: string[]; errors: string[] }> {
    const restored: string[] = []
    const errors: string[] = []

    for (const [absPath, backup] of snapshot.files) {
      try {
        if (backup.backupFileName === null) {
          // File didn't exist before — delete it (ref: applySnapshot new-file case)
          if (existsSync(absPath)) unlinkSync(absPath)
          restored.push(`${absPath} (deleted — was new)`)
        } else {
          const backupPath = join(this.backupDir, backup.backupFileName)
          if (!existsSync(backupPath)) {
            errors.push(`${absPath}: backup file missing`)
            continue
          }
          const content = readFileSync(backupPath)
          mkdirSync(dirname(absPath), { recursive: true })
          writeFileSync(absPath, content)
          restored.push(absPath)
        }
      } catch (err) {
        errors.push(`${absPath}: ${err}`)
      }
    }

    return { restored, errors }
  }

  // ── Internal: create a backup file ───────────────────────────────────────
  /**
   * Ref: fileHistory.ts createBackup
   * Name: sha256(absPath).slice(0,16)@v1
   * Null backup for non-existent files.
   */
  private async createBackup(absPath: string): Promise<FileBackup> {
    if (!existsSync(absPath)) {
      return { backupFileName: null, version: 1, backupTime: new Date() }
    }

    const hash = createHash('sha256').update(absPath).digest('hex').slice(0, 16)
    const backupFileName = `${hash}@v1`
    const backupPath = join(this.backupDir, backupFileName)

    try {
      copyFileSync(absPath, backupPath)
    } catch {
      mkdirSync(this.backupDir, { recursive: true })
      copyFileSync(absPath, backupPath)
    }

    return { backupFileName, version: 1, backupTime: new Date() }
  }
}

// ── Module-level singleton ────────────────────────────────────────────────────

let _instance: FileHistory | null = null

export function initFileHistory(sessionId: string): FileHistory {
  _instance = new FileHistory(sessionId)
  return _instance
}

export function getFileHistory(): FileHistory | null {
  return _instance
}

/**
 * Hook to call before any file write.
 * Registered with StrReplaceTool.setFileHistoryBackupHook and WriteFileTool.
 */
export async function trackFileEdit(absPath: string): Promise<void> {
  await _instance?.trackEdit(absPath)
}

export async function makeSnapshot(label: string): Promise<void> {
  _instance?.makeSnapshot(label)
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function formatAge(ms: number): string {
  if (ms < 60_000) return `${Math.floor(ms / 1000)}s ago`
  if (ms < 3_600_000) return `${Math.floor(ms / 60_000)}m ago`
  return `${Math.floor(ms / 3_600_000)}h ago`
}
