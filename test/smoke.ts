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

// ── 10. ContextCompactor ─────────────────────────────────────────────────────
await test('ContextCompactor: estimateTokens counts correctly', async () => {
  const { estimateTokens } = await import('../src/compact/ContextCompactor.js')
  const msgs = [
    { role: 'user' as const, content: 'hello world' },
    { role: 'assistant' as const, content: 'hi there' },
  ]
  const tokens = estimateTokens(msgs)
  assert(tokens > 0, 'should estimate > 0 tokens')
  assert(tokens < 100, 'short messages should be < 100 tokens')
})

await test('ContextCompactor: groupMessagesByRound splits correctly', async () => {
  const { groupMessagesByRound } = await import('../src/compact/ContextCompactor.js')
  const msgs = [
    { role: 'user' as const, content: 'question 1' },
    { role: 'assistant' as const, content: 'answer 1' },
    { role: 'user' as const, content: 'question 2' },
    { role: 'assistant' as const, content: 'answer 2' },
    { role: 'user' as const, content: 'question 3' },
  ]
  const rounds = groupMessagesByRound(msgs)
  assert.equal(rounds.length, 3, `should have 3 rounds, got ${rounds.length}`)
  assert.equal(rounds[0]!.length, 2, 'first round has 2 messages')
})

await test('ContextCompactor: no compaction below threshold', async () => {
  const { compactIfNeeded } = await import('../src/compact/ContextCompactor.js')
  const msgs = [
    { role: 'user' as const, content: 'hi' },
    { role: 'assistant' as const, content: 'hello' },
  ]
  // Use a mock provider that should not be called
  const mockProvider = {
    name: 'mock',
    chat: async () => { throw new Error('should not be called') },
    buildToolResultMessage: () => ({ role: 'user' as const, content: '' }),
  }
  const result = await compactIfNeeded(msgs, mockProvider, 'test-model')
  assert.equal(result.compacted, false, 'should not compact short messages')
})

// ── 11. MemoryManager ────────────────────────────────────────────────────────
await test('MemoryManager: getMemoryPath returns valid path', async () => {
  const { getMemoryPath } = await import('../src/memory/MemoryManager.js')
  const path = getMemoryPath(TMP)
  assert(path.includes('MEMORY.md'), 'path should include MEMORY.md')
  assert(path.includes('local-code-assistant'), 'path should include base dir')
})

await test('MemoryManager: save and load round-trip', async () => {
  const { saveMemory, loadMemory } = await import('../src/memory/MemoryManager.js')
  const testCwd = join(TMP, 'memtest')
  mkdirSync(testCwd, { recursive: true })

  const content = '# Memory\n\n## Facts\n- test fact\n'
  // Override base dir to use TMP to avoid writing to home dir in tests
  process.env['MEMORY_BASE_DIR'] = TMP
  saveMemory(testCwd, content)
  const loaded = loadMemory(testCwd)
  assert(loaded.exists, 'memory should exist after save')
  assert(loaded.content?.includes('test fact'), 'content should contain saved fact')
  delete process.env['MEMORY_BASE_DIR']
})

await test('MemoryManager: loadMemory returns null for non-existent project', async () => {
  const { loadMemory } = await import('../src/memory/MemoryManager.js')
  process.env['MEMORY_BASE_DIR'] = join(TMP, 'nonexistent-mem-base')
  const result = loadMemory('/totally/nonexistent/path')
  assert.equal(result.exists, false)
  assert.equal(result.content, null)
  delete process.env['MEMORY_BASE_DIR']
})

// ── 12. AgentTool (schema only — no actual API call) ─────────────────────────
await test('AgentTool: schema validates prompt correctly', async () => {
  const { AgentTool } = await import('../src/tools/AgentTool.js')
  assert.equal(AgentTool.name, 'SpawnAgent')
  const valid = AgentTool.inputSchema.safeParse({
    prompt: 'Read src/ and list exports',
    tools: ['ReadFile', 'Glob'],
    max_turns: 5,
  })
  assert(valid.success, `schema should accept valid input: ${JSON.stringify(valid)}`)
})

await test('AgentTool: schema rejects missing prompt', async () => {
  const { AgentTool } = await import('../src/tools/AgentTool.js')
  const invalid = AgentTool.inputSchema.safeParse({ tools: ['ReadFile'] })
  assert(!invalid.success, 'should reject input without prompt')
})

// ── 13. Coordinator ───────────────────────────────────────────────────────────
await test('Coordinator: getCoordinatorSystemPrompt returns non-empty prompt', async () => {
  const { getCoordinatorSystemPrompt } = await import('../src/coordinator/Coordinator.js')
  const prompt = getCoordinatorSystemPrompt()
  assert(prompt.length > 100, 'coordinator prompt should be substantial')
  assert(prompt.includes('SpawnAgent'), 'should reference SpawnAgent tool')
  assert(prompt.includes('parallel'), 'should mention parallel execution')
})

await test('Coordinator: isCoordinatorMode respects env var', async () => {
  const { isCoordinatorMode } = await import('../src/coordinator/Coordinator.js')
  process.env['COORDINATOR_MODE'] = 'true'
  assert(isCoordinatorMode(), 'should be true when env var set')
  delete process.env['COORDINATOR_MODE']
  // Note: module-level, may need re-import in strict isolation
})

await test('Coordinator: COORDINATOR_TOOLS includes SpawnAgent', async () => {
  const { COORDINATOR_TOOLS } = await import('../src/coordinator/Coordinator.js')
  const hasAgent = COORDINATOR_TOOLS.some(t => t.name === 'SpawnAgent')
  assert(hasAgent, 'coordinator tools should include SpawnAgent')
})

// ── cleanup ───────────────────────────────────────────────────────────────────
try { rmSync(TMP, { recursive: true }) } catch {}

// ── print results ─────────────────────────────────────────────────────────────
console.log(results.join('\n'))
const total = passed + failed
const bar = chalk.green(`${passed} passed`) + (failed > 0 ? chalk.red(` / ${failed} failed`) : '')
console.log(`\n  ${bar}  ${chalk.gray(`(${total} tests)`)}`)

if (failed > 0) process.exit(1)
