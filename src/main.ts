#!/usr/bin/env node
/**
 * Entry point for local-code-assistant.
 *
 * Design references:
 *  - src/main.tsx (profileCheckpoint at entry, commander CLI setup, setup() call)
 *  - src/setup.ts (Node version check, setCwd, session init)
 *
 * Usage:
 *   npx tsx src/main.ts [options] [cwd]
 *   node dist/main.js [options]
 */

import 'dotenv/config'
import { existsSync } from 'fs'
import { resolve } from 'path'
import chalk from 'chalk'
import { launchRepl } from './repl/Repl.js'
import type { PermissionMode } from './engine/types.js'
import type { HooksConfig } from './hooks/types.js'

// ── Simple CLI argument parser ────────────────────────────────────────────────
// (Avoids commander dependency; can be upgraded to commander for richer CLI)

const args = process.argv.slice(2)

function getFlag(name: string): string | undefined {
  const idx = args.indexOf(name)
  return idx !== -1 ? args[idx + 1] : undefined
}

function hasFlag(name: string): boolean {
  return args.includes(name)
}

if (hasFlag('--help') || hasFlag('-h')) {
  console.log(`
  ${chalk.bold.blue('local-code-assistant')} — AI-powered local code assistant

  ${chalk.bold('Usage:')}
    code-assistant [options] [directory]

  ${chalk.bold('Options:')}
    --model <model>       Model to use (default: deepseek-chat)
    --mode <mode>         Permission mode: ask | allow-all | deny-dangerous (default: ask)
    --resume <id>         Resume a previous session by ID prefix
    --coordinator         Enable coordinator mode (multi-agent task decomposition)
    --no-memory           Disable automatic memory injection
    --debug               Enable debug logging
    --help, -h            Show this help

  ${chalk.bold('Examples:')}
    code-assistant                      Start in current directory
    code-assistant ~/my-project         Start in a specific directory
    code-assistant --mode allow-all     No permission prompts
    code-assistant --coordinator        Multi-agent coordinator mode
    code-assistant --resume abc12345    Resume a previous session

  ${chalk.bold('In-session commands:')}
    /compact              Compress context window when it gets large
    /memory               Show project memory (MEMORY.md)
    /remember             Extract and save memories from this session
    /memory-edit          Open MEMORY.md in \$EDITOR
  `)
  process.exit(0)
}

// ── Node version guard (ref: setup.ts Node version check) ────────────────────
const nodeVersion = process.version.match(/^v(\d+)\./)?.[1]
if (!nodeVersion || parseInt(nodeVersion, 10) < 18) {
  console.error(
    chalk.bold.red('Error: local-code-assistant requires Node.js v18 or higher.'),
  )
  process.exit(1)
}

// ── API key guard ─────────────────────────────────────────────────────────────
const hasApiKey =
  process.env['ANTHROPIC_API_KEY'] ||
  process.env['DEEPSEEK_API_KEY'] ||
  process.env['OPENAI_API_KEY'] ||
  process.env['OPENAI_COMPAT_KEY']

if (!hasApiKey) {
  console.error(chalk.bold.red('Error: No API key found.'))
  console.error(chalk.gray('  Set one of: DEEPSEEK_API_KEY, ANTHROPIC_API_KEY, OPENAI_API_KEY'))
  console.error(chalk.gray('  Copy .env.example to .env and fill in your key.'))
  process.exit(1)
}

// ── Resolve working directory ─────────────────────────────────────────────────
// Collect values consumed by named flags so they are not mistaken for the cwd
const FLAGS_WITH_VALUES = ['--mode', '--model', '--resume']
const consumedByFlags = new Set(
  FLAGS_WITH_VALUES.flatMap(f => {
    const idx = args.indexOf(f)
    return idx !== -1 && args[idx + 1] ? [args[idx + 1]!] : []
  }),
)
const cwdArg = args.find(a => !a.startsWith('-') && !consumedByFlags.has(a))
const cwd = cwdArg ? resolve(cwdArg) : process.cwd()

if (!existsSync(cwd)) {
  console.error(chalk.red(`Error: Directory does not exist: ${cwd}`))
  process.exit(1)
}

// ── Load hooks config from .assistant-hooks.json if present ───────────────────
// Ref: src/services/mcp/config.ts (parseMcpConfig pattern)
let hooksConfig: HooksConfig | undefined
const hooksFile = resolve(cwd, '.assistant-hooks.json')
if (existsSync(hooksFile)) {
  try {
    const raw = await import(hooksFile, { assert: { type: 'json' } })
    hooksConfig = raw.default as HooksConfig
    console.log(chalk.gray(`  Loaded hooks from ${hooksFile}`))
  } catch (err) {
    console.warn(chalk.yellow(`  Warning: Failed to load hooks config: ${err}`))
  }
}

// ── Launch REPL ───────────────────────────────────────────────────────────────
await launchRepl({
  cwd,
  ...(getFlag('--model') !== undefined && { model: getFlag('--model') }),
  ...(getFlag('--mode') !== undefined && { permissionMode: getFlag('--mode') as PermissionMode }),
  ...(hooksConfig !== undefined && { hooksConfig }),
  debug: hasFlag('--debug'),
  ...(getFlag('--resume') !== undefined && { resumeSessionId: getFlag('--resume') }),
  coordinator: hasFlag('--coordinator'),
  noMemory: hasFlag('--no-memory'),
})
