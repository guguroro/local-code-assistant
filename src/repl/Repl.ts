/**
 * REPL — interactive terminal UI for the code assistant.
 *
 * Design references:
 *  - src/interactiveHelpers.tsx (renderAndRun, exitWithError, showSetupScreens)
 *  - src/replLauncher.tsx (launchRepl)
 *  - src/history.ts (addToHistory — readline history persistence)
 *
 * Key patterns:
 *  1. readline for input with persistent history file
 *  2. Slash commands (/help, /sessions, /resume, /clear, /exit)
 *  3. Streaming output with tool-call progress display
 *  4. Ctrl+C aborts current turn; second Ctrl+C exits
 *  5. Cost summary printed after each turn (ref: cost-tracker.ts display)
 *  6. Startup banner with model + working directory info
 */

import readline from 'readline'
import { writeFileSync, existsSync, mkdirSync } from 'fs'
import { join } from 'path'
import { homedir } from 'os'
import chalk from 'chalk'
import { QueryEngine } from '../engine/QueryEngine.js'
import type { QueryEngineConfig } from '../engine/QueryEngine.js'
import type { EngineEvent } from '../engine/QueryEngine.js'
import {
  createSession,
  listSessions,
  loadSession,
  getSessionSummary,
} from '../session/SessionStorage.js'
import {
  PermissionManager,
  createDefaultPermissionContext,
} from '../permissions/PermissionManager.js'
import { HookRunner } from '../hooks/HookRunner.js'
import { ReadFileTool } from '../tools/ReadFileTool.js'
import { WriteFileTool } from '../tools/WriteFileTool.js'
import { BashTool } from '../tools/BashTool.js'
import { GlobTool } from '../tools/GlobTool.js'
import { GrepTool } from '../tools/GrepTool.js'
import { formatCostSummary } from '../utils/cost.js'
import { logError, logInfo, enableDebug } from '../utils/logger.js'
import type { PermissionMode } from '../engine/types.js'
import type { HooksConfig } from '../hooks/types.js'

// ── Constants ─────────────────────────────────────────────────────────────────

const HISTORY_FILE = join(homedir(), '.local-code-assistant', 'history')
const MAX_HISTORY = 500
const BRAND = chalk.bold.blue('CodeAssistant')
const VERSION = '1.0.0'

// ── REPL options ──────────────────────────────────────────────────────────────

export type ReplOptions = {
  cwd: string
  model?: string | undefined
  permissionMode?: PermissionMode | undefined
  hooksConfig?: HooksConfig | undefined
  debug?: boolean | undefined
  resumeSessionId?: string | undefined
}

// ── Main REPL entry point ─────────────────────────────────────────────────────

export async function launchRepl(options: ReplOptions): Promise<void> {
  if (options.debug) enableDebug()

  const cwd = options.cwd
  const model = options.model ?? process.env['ASSISTANT_MODEL'] ?? 'claude-opus-4-5'
  const permMode = options.permissionMode ?? (process.env['PERMISSION_MODE'] as PermissionMode) ?? 'ask'

  // ── Ensure history dir ────────────────────────────────────────────────────
  mkdirSync(join(homedir(), '.local-code-assistant'), { recursive: true })

  // ── Build tools, permissions, hooks ──────────────────────────────────────
  const tools = [ReadFileTool, WriteFileTool, BashTool, GlobTool, GrepTool]
  const permContext = createDefaultPermissionContext(cwd, permMode)
  const permManager = new PermissionManager(permContext)
  const hookRunner = options.hooksConfig
    ? new HookRunner(options.hooksConfig)
    : undefined

  // ── Load or create session ────────────────────────────────────────────────
  let session = options.resumeSessionId
    ? (loadSession(options.resumeSessionId) ?? createSession(cwd, model))
    : createSession(cwd, model)

  session.cwd = cwd
  session.model = model

  const engineConfig: QueryEngineConfig = {
    session,
    tools,
    permissionManager: permManager,
    hookRunner,
    model,
  }
  let engine = new QueryEngine(engineConfig)

  // Detect active provider name for banner
  let providerName = 'unknown'
  try {
    const { createProvider } = await import('../providers/index.js')
    providerName = createProvider().name
  } catch { /* provider error shown later on first message */ }

  // ── Startup banner ────────────────────────────────────────────────────────
  printBanner(model, cwd, permMode, session.id, providerName)

  // ── readline setup ────────────────────────────────────────────────────────
  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    historySize: MAX_HISTORY,
    terminal: true,
    prompt: chalk.green('you') + chalk.gray(' ❯ '),
  })

  loadHistory(rl)

  let ctrlCCount = 0
  let inFlight = false

  rl.on('SIGINT', () => {
    if (inFlight) {
      console.log(chalk.yellow('\n  Aborting current request...'))
      engine.abort()
      inFlight = false
      rl.prompt()
    } else {
      ctrlCCount++
      if (ctrlCCount >= 2) {
        console.log(chalk.gray('\n  Goodbye!'))
        saveHistoryAndExit(rl, engine)
      } else {
        console.log(chalk.gray('\n  Press Ctrl+C again to exit'))
        rl.prompt()
      }
    }
  })

  rl.prompt()

  for await (const line of rl) {
    const input = line.trim()
    ctrlCCount = 0

    if (!input) {
      rl.prompt()
      continue
    }

    // ── Slash commands ──────────────────────────────────────────────────────
    if (input.startsWith('/')) {
      const handled = await handleSlashCommand(input, rl, engine, options, {
        model,
        permManager,
        hookRunner,
        cwd,
        onNewEngine: (e, s) => {
          engine = e
          session = s
        },
      })
      if (handled === 'exit') {
        saveHistoryAndExit(rl, engine)
        return
      }
      rl.prompt()
      continue
    }

    // ── Submit to engine ────────────────────────────────────────────────────
    inFlight = true
    console.log()

    try {
      for await (const event of engine.submitMessage(input)) {
        handleEvent(event)
      }
    } catch (err) {
      logError(err)
    }

    inFlight = false
    console.log()

    // Print cost after each exchange
    const costLine = formatCostSummary(engine.costRecordsList)
    if (costLine) console.log(chalk.gray('  ' + costLine))

    console.log()
    rl.prompt()
  }
}

// ── Event renderer ─────────────────────────────────────────────────────────────

function handleEvent(event: EngineEvent): void {
  switch (event.type) {
    case 'text_delta':
      process.stdout.write(chalk.white(event.text))
      break

    case 'tool_start':
      console.log()
      process.stdout.write(
        chalk.cyan(`  ⚙  ${event.toolName}`) + chalk.gray(' running...'),
      )
      break

    case 'tool_end': {
      const icon = event.isError ? chalk.red('✗') : chalk.green('✓')
      const preview = event.output.slice(0, 120).replace(/\n/g, ' ')
      const ellipsis = event.output.length > 120 ? '…' : ''
      process.stdout.write('\r' + ' '.repeat(50) + '\r')
      console.log(
        `  ${icon} ${chalk.cyan(event.toolName)}  ${chalk.gray(preview + ellipsis)}`,
      )
      break
    }

    case 'turn_end':
      // Intentionally silent; cost is printed after the loop in launchRepl
      break

    case 'error':
      console.log()
      console.log(chalk.red(`  ✗ ${event.message}`))
      break
  }
}

// ── Slash command handler ─────────────────────────────────────────────────────

type SlashCtx = {
  model: string
  permManager: PermissionManager
  hookRunner?: HookRunner | undefined
  cwd: string
  onNewEngine: (engine: QueryEngine, session: ReturnType<typeof createSession>) => void
}

async function handleSlashCommand(
  input: string,
  rl: readline.Interface,
  engine: QueryEngine,
  options: ReplOptions,
  ctx: SlashCtx,
): Promise<'exit' | 'ok'> {
  const [cmd, ...args] = input.split(/\s+/)

  switch (cmd) {
    case '/help':
    case '/h':
      printHelp()
      break

    case '/clear':
      console.clear()
      printBanner(ctx.model, ctx.cwd, options.permissionMode ?? 'ask', engine.session.id)
      break

    case '/new': {
      const newSession = createSession(ctx.cwd, ctx.model)
      const newEngine = new QueryEngine({
        session: newSession,
        tools: [ReadFileTool, WriteFileTool, BashTool, GlobTool, GrepTool],
        permissionManager: ctx.permManager,
        hookRunner: ctx.hookRunner,
        model: ctx.model,
      })
      ctx.onNewEngine(newEngine, newSession)
      logInfo(`New session started: ${newSession.id.slice(0, 8)}`)
      break
    }

    case '/sessions': {
      const sessions = listSessions().slice(0, 10)
      if (sessions.length === 0) {
        console.log(chalk.gray('  No saved sessions.'))
      } else {
        console.log(chalk.bold('\n  Recent sessions:'))
        sessions.forEach((s, i) => {
          const marker = s.id === engine.session.id ? chalk.green(' ← current') : ''
          console.log(
            chalk.gray(`  ${i + 1}.`) +
              ` ${getSessionSummary(s)}  ` +
              chalk.gray(s.id.slice(0, 8)) +
              marker,
          )
        })
        console.log()
      }
      break
    }

    case '/resume': {
      const sessionId = args[0]
      if (!sessionId) {
        console.log(chalk.gray('  Usage: /resume <session-id>'))
        break
      }
      const loaded = loadSession(sessionId)
      if (!loaded) {
        console.log(chalk.red(`  Session not found: ${sessionId}`))
        break
      }
      const resumedEngine = new QueryEngine({
        session: loaded,
        tools: [ReadFileTool, WriteFileTool, BashTool, GlobTool, GrepTool],
        permissionManager: ctx.permManager,
        hookRunner: ctx.hookRunner,
        model: ctx.model,
      })
      ctx.onNewEngine(resumedEngine, loaded)
      logInfo(`Resumed session: ${loaded.title}`)
      break
    }

    case '/cost':
      console.log('  ' + (formatCostSummary(engine.costRecordsList) || chalk.gray('No usage yet')))
      break

    case '/tools':
      console.log(chalk.bold('\n  Available tools:'))
      ;[ReadFileTool, WriteFileTool, BashTool, GlobTool, GrepTool].forEach(t => {
        console.log(chalk.gray(`  • ${chalk.cyan(t.name.padEnd(12))} ${t.searchHint ?? ''}`) )
      })
      console.log()
      break

    case '/session':
      console.log(chalk.gray(`  Session ID: ${engine.session.id}`))
      console.log(chalk.gray(`  Title:      ${engine.session.title}`))
      console.log(chalk.gray(`  Messages:   ${engine.session.messages.length}`))
      console.log(chalk.gray(`  Model:      ${engine.session.model}`))
      break

    case '/exit':
    case '/quit':
    case '/q':
      return 'exit'

    default:
      console.log(chalk.gray(`  Unknown command: ${cmd}. Type /help for help.`))
  }

  return 'ok'
}

// ── Helpers ───────────────────────────────────────────────────────────────────

function printBanner(
  model: string,
  cwd: string,
  mode: PermissionMode,
  sessionId: string,
  provider = '',
): void {
  console.log()
  console.log(`  ${BRAND} ${chalk.gray('v' + VERSION)}`)
  if (provider) console.log(chalk.gray(`  Provider: ${chalk.cyan(provider)}`))
  console.log(chalk.gray(`  Model: ${chalk.white(model)}`))
  console.log(chalk.gray(`  CWD:   ${chalk.white(cwd)}`))
  console.log(chalk.gray(`  Mode:  ${chalk.white(mode)}`))
  console.log(chalk.gray(`  ID:    ${chalk.white(sessionId.slice(0, 8))}`))
  console.log(chalk.gray('  Type /help for commands. Ctrl+C twice to exit.'))
  console.log()
}

function printHelp(): void {
  console.log(chalk.bold('\n  Slash commands:'))
  const cmds: [string, string][] = [
    ['/help', 'Show this help'],
    ['/clear', 'Clear the screen'],
    ['/new', 'Start a new session'],
    ['/sessions', 'List recent sessions'],
    ['/resume <id>', 'Resume a session by ID prefix'],
    ['/session', 'Show current session info'],
    ['/cost', 'Show API cost so far'],
    ['/tools', 'List available tools'],
    ['/exit', 'Quit the assistant'],
  ]
  cmds.forEach(([cmd, desc]) => {
    console.log(chalk.cyan(`  ${cmd.padEnd(20)}`) + chalk.gray(desc))
  })
  console.log()
}

function loadHistory(rl: readline.Interface): void {
  if (!existsSync(HISTORY_FILE)) return
  try {
    const content = require('fs').readFileSync(HISTORY_FILE, 'utf-8')
    const lines: string[] = content.split('\n').filter(Boolean).reverse()
    ;(rl as unknown as { history: string[] }).history = lines.slice(0, MAX_HISTORY)
  } catch {
    // Ignore history load errors
  }
}

function saveHistoryAndExit(rl: readline.Interface, engine: QueryEngine): void {
  // Save readline history
  try {
    const history = (rl as unknown as { history: string[] }).history ?? []
    writeFileSync(HISTORY_FILE, history.slice(0, MAX_HISTORY).reverse().join('\n'))
  } catch {
    // Ignore save errors
  }

  // Fire SessionEnd hook
  engine['config'].hookRunner
    ?.run('SessionEnd', {
      event: 'SessionEnd',
      session_id: engine.session.id,
      cwd: engine.session.cwd,
    })
    .catch(() => {})

  rl.close()
  process.exit(0)
}
