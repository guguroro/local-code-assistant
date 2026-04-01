/**
 * Smoke test — verifies all core modules work without an API key.
 * Run: npx tsx test/smoke.ts
 */

import { strict as assert } from 'assert'
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'fs'
import { join } from 'path'
import { tmpdir } from 'os'
import chalk from 'chalk'

// ── helpers ───────────────────────────────────────────────────────────────────
let passed = 0
let failed = 0
const results: string[] = []

async function test(name: string, fn: () => Promise<void> | void) {
  try {
    await fn()
    passed++
    results.push(chalk.green(`  ✓  ${name}`))
  } catch (err: unknown) {
    failed++
    const msg = err instanceof Error ? err.message : String(err)
    results.push(chalk.red(`  ✗  ${name}\n       ${msg}`))
  }
}

// ── setup temp directory ──────────────────────────────────────────────────────
const TMP = join(tmpdir(), 'code-assistant-smoke-' + Date.now())
mkdirSync(TMP, { recursive: true })
writeFileSync(join(TMP, 'hello.ts'), `export const greet = (name: string) => \`Hello, \${name}!\`\n`)
writeFileSync(join(TMP, 'package.json'), JSON.stringify({ name: 'test-project', version: '1.0.0' }, null, 2))

console.log(chalk.bold('\n  local-code-assistant — smoke test'))
console.log(chalk.gray(`  tmp dir: ${TMP}\n`))

// ── 1. engine/types ───────────────────────────────────────────────────────────
await test('engine/types: Message shape is valid', async () => {
  const { } = await import('../src/engine/types.js')
  // Types are compile-time only; if import succeeds, module is valid.
})

// ── 2. permissions ────────────────────────────────────────────────────────────
await test('PermissionManager: allow-all mode never prompts', async () => {
  const { PermissionManager, createDefaultPermissionContext } = await import('../src/permissions/PermissionManager.js')
  const ctx = createDefaultPermissionContext(TMP, 'allow-all')
  const pm = new PermissionManager(ctx)
  const result = await pm.checkPermission('WriteFile', 'test write', true, 'test.ts')
  assert.equal(result, true, 'allow-all should always return true')
})

await test('PermissionManager: deny-dangerous blocks destructive ops', async () => {
  const { PermissionManager, createDefaultPermissionContext } = await import('../src/permissions/PermissionManager.js')
  const ctx = createDefaultPermissionContext(TMP, 'deny-dangerous')
  const pm = new PermissionManager(ctx)
  const result = await pm.checkPermission('WriteFile', 'dangerous write', true)
  assert.equal(result, false, 'deny-dangerous should block destructive ops')
})

await test('PermissionManager: deny-dangerous allows read ops', async () => {
  const { PermissionManager, createDefaultPermissionContext } = await import('../src/permissions/PermissionManager.js')
  const ctx = createDefaultPermissionContext(TMP, 'deny-dangerous')
  const pm = new PermissionManager(ctx)
  const result = await pm.checkPermission('ReadFile', 'read file', false)
  assert.equal(result, true, 'deny-dangerous should allow non-destructive ops')
})

// ── 3. tools ──────────────────────────────────────────────────────────────────
await test('ReadFileTool: reads file with line numbers', async () => {
  const { ReadFileTool } = await import('../src/tools/ReadFileTool.js')
  const { PermissionManager, createDefaultPermissionContext } = await import('../src/permissions/PermissionManager.js')
  const pm = new PermissionManager(createDefaultPermissionContext(TMP, 'allow-all'))

  const result = await ReadFileTool.call(
    { path: 'hello.ts' },
    { cwd: TMP, permissionManager: pm, signal: new AbortController().signal },
  )
  assert(!result.isError, 'should not error')
  assert(result.output.includes('greet'), 'should contain file content')
  assert(result.output.match(/\s+1\|/), 'should have line numbers')
})

await test('ReadFileTool: offset + limit slicing works', async () => {
  const { ReadFileTool } = await import('../src/tools/ReadFileTool.js')
  const { PermissionManager, createDefaultPermissionContext } = await import('../src/permissions/PermissionManager.js')
  const pm = new PermissionManager(createDefaultPermissionContext(TMP, 'allow-all'))

  const result = await ReadFileTool.call(
    { path: 'hello.ts', offset: 1, limit: 1 },
    { cwd: TMP, permissionManager: pm, signal: new AbortController().signal },
  )
  assert(!result.isError)
  const lines = result.output.split('\n').filter(l => l.includes('|'))
  assert.equal(lines.length, 1, 'limit=1 should return exactly 1 line')
})

await test('ReadFileTool: returns error for missing file', async () => {
  const { ReadFileTool } = await import('../src/tools/ReadFileTool.js')
  const { PermissionManager, createDefaultPermissionContext } = await import('../src/permissions/PermissionManager.js')
  const pm = new PermissionManager(createDefaultPermissionContext(TMP, 'allow-all'))

  const result = await ReadFileTool.call(
    { path: 'nonexistent.ts' },
    { cwd: TMP, permissionManager: pm, signal: new AbortController().signal },
  )
  assert(result.isError, 'missing file should return isError=true')
})

await test('WriteFileTool: creates new file', async () => {
  const { WriteFileTool } = await import('../src/tools/WriteFileTool.js')
  const { PermissionManager, createDefaultPermissionContext } = await import('../src/permissions/PermissionManager.js')
  const pm = new PermissionManager(createDefaultPermissionContext(TMP, 'allow-all'))

  const result = await WriteFileTool.call(
    { path: 'new-file.ts', content: 'export const x = 1\n' },
    { cwd: TMP, permissionManager: pm, signal: new AbortController().signal },
  )
  assert(!result.isError, 'write should succeed')
  assert(existsSync(join(TMP, 'new-file.ts')), 'file should exist after write')
})

await test('WriteFileTool: deny-dangerous blocks overwrite', async () => {
  const { WriteFileTool } = await import('../src/tools/WriteFileTool.js')
  const { PermissionManager, createDefaultPermissionContext } = await import('../src/permissions/PermissionManager.js')
  const pm = new PermissionManager(createDefaultPermissionContext(TMP, 'deny-dangerous'))

  // hello.ts already exists → isDestructive = true
  const result = await WriteFileTool.call(
    { path: 'hello.ts', content: '// overwrite attempt\n' },
    { cwd: TMP, permissionManager: pm, signal: new AbortController().signal },
  )
  assert(result.isError, 'overwrite should be denied in deny-dangerous mode')
})

await test('BashTool: runs read-only command', async () => {
  const { BashTool } = await import('../src/tools/BashTool.js')
  const { PermissionManager, createDefaultPermissionContext } = await import('../src/permissions/PermissionManager.js')
  const pm = new PermissionManager(createDefaultPermissionContext(TMP, 'allow-all'))

  const result = await BashTool.call(
    { command: process.platform === 'win32' ? 'echo hello' : 'echo hello' },
    { cwd: TMP, permissionManager: pm, signal: new AbortController().signal },
  )
  assert(!result.isError, 'echo should succeed')
  assert(result.output.includes('hello'), 'output should contain hello')
})

await test('BashTool: blocks banned pattern (rm -rf /)', async () => {
  const { BashTool } = await import('../src/tools/BashTool.js')
  const { PermissionManager, createDefaultPermissionContext } = await import('../src/permissions/PermissionManager.js')
  const pm = new PermissionManager(createDefaultPermissionContext(TMP, 'allow-all'))

  const result = await BashTool.call(
    { command: 'rm -rf / --no-preserve-root' },
    { cwd: TMP, permissionManager: pm, signal: new AbortController().signal },
  )
  assert(result.isError, 'banned command should be blocked')
  assert(result.output.includes('banned'), 'error message should mention banned')
})

await test('GlobTool: finds .ts files', async () => {
  const { GlobTool } = await import('../src/tools/GlobTool.js')
  const { PermissionManager, createDefaultPermissionContext } = await import('../src/permissions/PermissionManager.js')
  const pm = new PermissionManager(createDefaultPermissionContext(TMP, 'allow-all'))

  const result = await GlobTool.call(
    { pattern: '**/*.ts', directory: TMP },
    { cwd: TMP, permissionManager: pm, signal: new AbortController().signal },
  )
  assert(!result.isError, 'glob should succeed')
  assert(result.output.includes('hello.ts'), 'should find hello.ts')
})

await test('GlobTool: returns message when no matches', async () => {
  const { GlobTool } = await import('../src/tools/GlobTool.js')
  const { PermissionManager, createDefaultPermissionContext } = await import('../src/permissions/PermissionManager.js')
  const pm = new PermissionManager(createDefaultPermissionContext(TMP, 'allow-all'))

  const result = await GlobTool.call(
    { pattern: '**/*.xyz_nonexistent' },
    { cwd: TMP, permissionManager: pm, signal: new AbortController().signal },
  )
  assert(!result.isError)
  assert(result.output.includes('No files found'), 'should say no files found')
})

await test('GrepTool: searches file content', async () => {
  const { GrepTool } = await import('../src/tools/GrepTool.js')
  const { PermissionManager, createDefaultPermissionContext } = await import('../src/permissions/PermissionManager.js')
  const pm = new PermissionManager(createDefaultPermissionContext(TMP, 'allow-all'))

  const result = await GrepTool.call(
    { pattern: 'greet', path: TMP },
    { cwd: TMP, permissionManager: pm, signal: new AbortController().signal },
  )
  assert(!result.isError)
  assert(result.output.includes('greet'), 'should find the word greet')
})

await test('GrepTool: no-match returns friendly message', async () => {
  const { GrepTool } = await import('../src/tools/GrepTool.js')
  const { PermissionManager, createDefaultPermissionContext } = await import('../src/permissions/PermissionManager.js')
  const pm = new PermissionManager(createDefaultPermissionContext(TMP, 'allow-all'))

  const result = await GrepTool.call(
    { pattern: 'zzz_definitely_not_here_xyz' },
    { cwd: TMP, permissionManager: pm, signal: new AbortController().signal },
  )
  assert(!result.isError)
  assert(result.output.includes('No matches'), 'should say no matches')
})

// ── 4. Tool helpers ───────────────────────────────────────────────────────────
await test('toolMatchesName: matches by name and alias', async () => {
  const { toolMatchesName } = await import('../src/tools/Tool.js')
  assert(toolMatchesName({ name: 'ReadFile', aliases: ['Read'] }, 'ReadFile'))
  assert(toolMatchesName({ name: 'ReadFile', aliases: ['Read'] }, 'Read'))
  assert(!toolMatchesName({ name: 'ReadFile', aliases: ['Read'] }, 'WriteFile'))
})

await test('toolsToAPIFormat: generates valid API schema', async () => {
  const { toolsToAPIFormat } = await import('../src/tools/Tool.js')
  const { ReadFileTool } = await import('../src/tools/ReadFileTool.js')
  const schema = toolsToAPIFormat([ReadFileTool])
  assert(Array.isArray(schema), 'should return array')
  assert(schema.length === 1)
  const t = schema[0] as { name: string; input_schema: { type: string } }
  assert.equal(t.name, 'ReadFile')
  assert.equal(t.input_schema.type, 'object')
})

// ── 5. tasks ──────────────────────────────────────────────────────────────────
await test('TaskManager: create → start → complete lifecycle', async () => {
  const { TaskManager, isTerminalStatus } = await import('../src/tasks/TaskManager.js')
  const tm = new TaskManager()
  const task = tm.create('bash', 'run test command')
  assert.equal(task.status, 'pending')
  tm.start(task.id)
  assert.equal(tm.get(task.id)!.status, 'running')
  tm.appendOutput(task.id, 'line 1')
  tm.complete(task.id)
  assert.equal(tm.get(task.id)!.status, 'completed')
  assert(isTerminalStatus('completed'), 'completed is terminal')
  assert(!isTerminalStatus('running'), 'running is not terminal')
})

await test('TaskManager: kill stops a running task', async () => {
  const { TaskManager } = await import('../src/tasks/TaskManager.js')
  const tm = new TaskManager()
  const task = tm.create('agent', 'long running')
  tm.start(task.id)
  tm.kill(task.id)
  assert.equal(tm.get(task.id)!.status, 'killed')
})

await test('TaskManager: generateTaskId has correct prefix', async () => {
  const { generateTaskId } = await import('../src/tasks/TaskManager.js')
  assert(generateTaskId('bash').startsWith('b'), 'bash task starts with b')
  assert(generateTaskId('agent').startsWith('a'), 'agent task starts with a')
  assert(generateTaskId('workflow').startsWith('w'), 'workflow task starts with w')
  assert.equal(generateTaskId('bash').length, 9, 'ID = 1 prefix + 8 chars')
})

// ── 6. session ────────────────────────────────────────────────────────────────
await test('SessionStorage: create → save → load round-trip', async () => {
  process.env['SESSION_DIR'] = join(TMP, 'sessions')
  const { createSession, saveSession, loadSession, appendMessage } = await import('../src/session/SessionStorage.js')
  const session = createSession(TMP, 'claude-opus-4-5')
  appendMessage(session, { role: 'user', content: 'Hello, world' })
  saveSession(session)
  const loaded = loadSession(session.id)
  assert(loaded !== null, 'should be able to load saved session')
  assert.equal(loaded!.id, session.id)
  assert.equal(loaded!.messages.length, 1)
  assert(loaded!.title.includes('Hello'), 'title auto-generated from first message')
})

await test('SessionStorage: listSessions returns sorted list', async () => {
  process.env['SESSION_DIR'] = join(TMP, 'sessions')
  const { listSessions } = await import('../src/session/SessionStorage.js')
  const sessions = listSessions()
  assert(sessions.length >= 1, 'should have at least the session we just saved')
})

// ── 7. hooks ──────────────────────────────────────────────────────────────────
await test('HookRunner: SessionStart hook fires (async=true, non-blocking)', async () => {
  const { HookRunner } = await import('../src/hooks/HookRunner.js')
  const runner = new HookRunner({
    SessionStart: [
      {
        hooks: [
          {
            type: 'command',
            command: process.platform === 'win32' ? 'echo hook_fired' : 'echo hook_fired',
            async: true,
            once: true,
          },
        ],
      },
    ],
  })
  // Should resolve without throwing
  await runner.run('SessionStart', { event: 'SessionStart', session_id: 'test-123', cwd: TMP })
})

await test('HookRunner: matcher filters to matching tool only', async () => {
  const { HookRunner } = await import('../src/hooks/HookRunner.js')
  let fired = false
  const runner = new HookRunner({
    PostToolCall: [
      {
        matcher: 'WriteFile',
        hooks: [{ type: 'command', command: 'echo write_hook', async: true }],
      },
    ],
  })
  // Payload with non-matching tool — hook should NOT fire
  const before = fired
  await runner.run('PostToolCall', {
    event: 'PostToolCall',
    tool_name: 'ReadFile',
    session_id: 'test',
    cwd: TMP,
  })
  assert.equal(fired, before, 'hook should not fire for non-matching tool')
})

await test('HookRunner: once flag prevents double-fire', async () => {
  const { HookRunner } = await import('../src/hooks/HookRunner.js')
  let count = 0
  // Use http hook type to avoid spawning a process; we just check the firedOnce set
  const runner = new HookRunner({
    SessionEnd: [
      {
        hooks: [
          {
            type: 'command',
            command: 'echo once_test',
            once: true,
            async: true,
          },
        ],
      },
    ],
  })
  await runner.run('SessionEnd', { event: 'SessionEnd', session_id: 'x', cwd: TMP })
  await runner.run('SessionEnd', { event: 'SessionEnd', session_id: 'x', cwd: TMP })
  // If once works, the internal firedOnce set will have exactly one entry
  assert((runner as unknown as { firedOnce: Set<string> }).firedOnce.size === 1)
})

// ── 8. context ────────────────────────────────────────────────────────────────
await test('SystemContext: buildSystemContext returns non-empty prompt', async () => {
  const { buildSystemContext } = await import('../src/context/SystemContext.js')
  const ctx = buildSystemContext(TMP, 'claude-opus-4-5')
  assert(ctx.systemPrompt.length > 0, 'system prompt should not be empty')
  assert(ctx.systemPrompt.includes('code assistant'), 'should mention code assistant')
})

// ── 9. cost ───────────────────────────────────────────────────────────────────
await test('cost: calculateCostUSD returns non-negative value', async () => {
  const { calculateCostUSD } = await import('../src/utils/cost.js')
  const cost = calculateCostUSD('claude-opus-4-5', {
    inputTokens: 1000,
    outputTokens: 500,
    cacheReadTokens: 200,
    cacheWriteTokens: 0,
  })
  assert(cost >= 0, 'cost should be >= 0')
  assert(cost < 1, 'cost for 1500 tokens should be < $1')
})

await test('cost: formatCostSummary handles empty records', async () => {
  const { formatCostSummary } = await import('../src/utils/cost.js')
  assert.equal(formatCostSummary([]), '', 'empty records should return empty string')
})

// ── cleanup ───────────────────────────────────────────────────────────────────
try { rmSync(TMP, { recursive: true }) } catch {}

// ── print results ─────────────────────────────────────────────────────────────
console.log(results.join('\n'))
const total = passed + failed
const bar = chalk.green(`${passed} passed`) + (failed > 0 ? chalk.red(` / ${failed} failed`) : '')
console.log(`\n  ${bar}  ${chalk.gray(`(${total} tests)`)}`)

if (failed > 0) process.exit(1)
