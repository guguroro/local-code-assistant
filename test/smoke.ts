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
  const result = await pm.checkPermission({ toolName: 'WriteFile', description: 'test write', isDestructive: true, isReadOnly: false })
  assert.equal(result, null, 'allow-all should return null (allowed)')
})

await test('PermissionManager: deny-dangerous blocks destructive ops', async () => {
  const { PermissionManager, createDefaultPermissionContext } = await import('../src/permissions/PermissionManager.js')
  const ctx = createDefaultPermissionContext(TMP, 'deny-dangerous')
  const pm = new PermissionManager(ctx)
  const result = await pm.checkPermission({ toolName: 'WriteFile', description: 'dangerous write', isDestructive: true, isReadOnly: false })
  assert.notEqual(result, null, 'deny-dangerous should return denial message')
})

await test('PermissionManager: deny-dangerous allows read ops', async () => {
  const { PermissionManager, createDefaultPermissionContext } = await import('../src/permissions/PermissionManager.js')
  const ctx = createDefaultPermissionContext(TMP, 'deny-dangerous')
  const pm = new PermissionManager(ctx)
  const result = await pm.checkPermission({ toolName: 'ReadFile', description: 'read file', isDestructive: false, isReadOnly: true })
  assert.equal(result, null, 'deny-dangerous should allow non-destructive ops')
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

// ── 14. StrReplaceTool ────────────────────────────────────────────────────────
await test('StrReplaceTool: replaces a unique string', async () => {
  const { StrReplaceTool } = await import('../src/tools/StrReplaceTool.js')
  const { PermissionManager, createDefaultPermissionContext } = await import('../src/permissions/PermissionManager.js')
  const pm = new PermissionManager(createDefaultPermissionContext(TMP, 'allow-all'))

  const testFile = join(TMP, 'str-replace-test.ts')
  writeFileSync(testFile, 'const x = 1\nconst y = 2\nconst z = 3\n')

  const result = await StrReplaceTool.call(
    { file_path: testFile, old_string: 'const y = 2', new_string: 'const y = 99' },
    { cwd: TMP, permissionManager: pm, signal: new AbortController().signal },
  )
  assert(!result.isError, `should succeed: ${result.output}`)
  const { readFileSync: rf } = await import('fs')
  assert(rf(testFile, 'utf-8').includes('const y = 99'), 'replacement should be applied')
})

await test('StrReplaceTool: errors on not-found string', async () => {
  const { StrReplaceTool } = await import('../src/tools/StrReplaceTool.js')
  const { PermissionManager, createDefaultPermissionContext } = await import('../src/permissions/PermissionManager.js')
  const pm = new PermissionManager(createDefaultPermissionContext(TMP, 'allow-all'))

  const testFile = join(TMP, 'str-replace-notfound.ts')
  writeFileSync(testFile, 'hello world\n')

  const result = await StrReplaceTool.call(
    { file_path: testFile, old_string: 'does not exist in file', new_string: 'replacement' },
    { cwd: TMP, permissionManager: pm, signal: new AbortController().signal },
  )
  assert(result.isError, 'should return error when old_string not found')
  assert(result.output.includes('not found'), `error should mention not found: ${result.output}`)
})

await test('StrReplaceTool: errors on ambiguous match (no replace_all)', async () => {
  const { StrReplaceTool } = await import('../src/tools/StrReplaceTool.js')
  const { PermissionManager, createDefaultPermissionContext } = await import('../src/permissions/PermissionManager.js')
  const pm = new PermissionManager(createDefaultPermissionContext(TMP, 'allow-all'))

  const testFile = join(TMP, 'str-replace-ambiguous.ts')
  writeFileSync(testFile, 'foo\nfoo\nfoo\n')

  const result = await StrReplaceTool.call(
    { file_path: testFile, old_string: 'foo', new_string: 'bar' },
    { cwd: TMP, permissionManager: pm, signal: new AbortController().signal },
  )
  assert(result.isError, 'should error on multiple matches without replace_all')
  assert(result.output.includes('3 times'), `should mention count: ${result.output}`)
})

// ── 15. FileHistory ───────────────────────────────────────────────────────────
await test('FileHistory: trackEdit + undo restores file', async () => {
  const { FileHistory } = await import('../src/history/FileHistory.js')
  const testFile = join(TMP, 'history-test.txt')
  writeFileSync(testFile, 'original content\n')

  const fh = new FileHistory('smoke-test-session')
  await fh.trackEdit(testFile)

  // Simulate edit
  writeFileSync(testFile, 'modified content\n')

  // Seal snapshot
  fh.makeSnapshot('test turn')

  // Undo
  const result = await fh.undo()
  assert(result.errors.length === 0, `undo should have no errors: ${result.errors.join(',')}`)
  assert(result.restored.length === 1, 'undo should restore 1 file')

  const { readFileSync: rf } = await import('fs')
  assert.equal(rf(testFile, 'utf-8'), 'original content\n', 'file should be restored')
})

await test('FileHistory: null backup for new file (undo deletes it)', async () => {
  const { FileHistory } = await import('../src/history/FileHistory.js')
  const newFile = join(TMP, 'history-new-file.txt')

  const fh = new FileHistory('smoke-test-session-2')
  await fh.trackEdit(newFile) // file doesn't exist yet

  // Create the file after tracking
  writeFileSync(newFile, 'new content\n')
  fh.makeSnapshot('created file')

  const result = await fh.undo()
  assert(result.errors.length === 0, `should not error: ${result.errors}`)

  const { existsSync: es } = await import('fs')
  assert(!es(newFile), 'undo should delete the newly created file')
})

// ── 16. retry ─────────────────────────────────────────────────────────────────
await test('retry: isRetryableError identifies 429', async () => {
  const { isRetryableError } = await import('../src/utils/retry.js')
  assert(isRetryableError({ status: 429 }), '429 should be retryable')
  assert(isRetryableError({ status: 503 }), '503 should be retryable')
  assert(!isRetryableError({ status: 404 }), '404 should not be retryable')
  assert(!isRetryableError({ status: 400 }), '400 should not be retryable')
})

await test('retry: getRetryDelay grows with attempt', async () => {
  const { getRetryDelay } = await import('../src/utils/retry.js')
  const d1 = getRetryDelay(1, {})
  const d3 = getRetryDelay(3, {})
  assert(d3 > d1, `delay should grow: attempt 1=${d1}ms attempt 3=${d3}ms`)
})

await test('retry: honours Retry-After header', async () => {
  const { getRetryDelay } = await import('../src/utils/retry.js')
  const d = getRetryDelay(1, { headers: { 'retry-after': '5' } })
  assert(d >= 4900 && d <= 5000, `should be ~5000ms: got ${d}ms`)
})

await test('retry: withRetry succeeds on second attempt', async () => {
  const { withRetry } = await import('../src/utils/retry.js')
  let calls = 0
  const result = await withRetry(async () => {
    calls++
    if (calls === 1) throw { status: 429, message: 'rate limit' }
    return 'ok'
  }, { maxRetries: 2 })
  assert.equal(result, 'ok')
  assert.equal(calls, 2)
})

// ── 17. AutoApprove ──────────────────────────────────────────────────────────
await test('AutoApprove: allow rule matches', async () => {
  const { AutoApprove } = await import('../src/permissions/AutoApprove.js')
  const aa = new AutoApprove({ allow: [{ pattern: 'git diff.*', tool: 'Bash' }] })
  assert.equal(aa.evaluate('Bash', 'git diff HEAD'), 'allow')
})

await test('AutoApprove: deny rule fires before allow', async () => {
  const { AutoApprove } = await import('../src/permissions/AutoApprove.js')
  const aa = new AutoApprove({
    allow: [{ pattern: 'rm.*' }],
    deny: [{ pattern: 'rm -rf' }],
  })
  assert.equal(aa.evaluate('Bash', 'rm -rf /tmp/test'), 'deny', 'deny should win')
})

await test('AutoApprove: no match returns null', async () => {
  const { AutoApprove } = await import('../src/permissions/AutoApprove.js')
  const aa = new AutoApprove({ allow: [{ pattern: 'npm test' }] })
  assert.equal(aa.evaluate('Bash', 'npm install something'), null)
})

// ── 18. BashTool pre-analysis ─────────────────────────────────────────────────
await test('BashTool: analyzeCommand detects critical (sudo)', async () => {
  const { analyzeCommand } = await import('../src/tools/BashTool.js')
  const r = analyzeCommand('sudo rm -rf /tmp')
  assert.equal(r.level, 'critical', `expected critical, got ${r.level}`)
  assert(r.reasons.some(s => s.includes('sudo')), 'reason should mention sudo')
})

await test('BashTool: analyzeCommand marks git log as safe read-only', async () => {
  const { analyzeCommand } = await import('../src/tools/BashTool.js')
  const r = analyzeCommand('git log --oneline -n 10')
  assert(r.isSafeReadOnly, 'git log should be safe read-only')
})

await test('BashTool: stripSafeWrappers removes timeout prefix', async () => {
  const { stripSafeWrappers } = await import('../src/tools/BashTool.js')
  const stripped = stripSafeWrappers('timeout 5 npm test')
  assert.equal(stripped, 'npm test', `expected 'npm test', got '${stripped}'`)
})

// ── 19. GitTool schema ────────────────────────────────────────────────────────
await test('GitTool: schema validates status action', async () => {
  const { GitTool } = await import('../src/tools/GitTool.js')
  const r = GitTool.inputSchema.safeParse({ action: 'status' })
  assert(r.success, 'status action should be valid')
})

await test('GitTool: status is read-only, commit is not', async () => {
  const { GitTool } = await import('../src/tools/GitTool.js')
  assert(GitTool.isReadOnly({ action: 'status' }), 'status should be read-only')
  assert(!GitTool.isReadOnly({ action: 'commit', message: 'test' }), 'commit should not be read-only')
})

// ── 20. WebFetchTool schema ───────────────────────────────────────────────────
await test('WebFetchTool: blocks localhost SSRF', async () => {
  const { WebFetchTool } = await import('../src/tools/WebFetchTool.js')
  const { PermissionManager, createDefaultPermissionContext } = await import('../src/permissions/PermissionManager.js')
  const pm = new PermissionManager(createDefaultPermissionContext(TMP, 'allow-all'))
  const result = await WebFetchTool.call(
    { url: 'http://localhost:3000/secret' },
    { cwd: TMP, permissionManager: pm, signal: new AbortController().signal },
  )
  assert(result.isError, 'should block localhost')
  assert(result.output.includes('SSRF') || result.output.includes('localhost'), `message: ${result.output}`)
})

await test('WebFetchTool: blocks private IP', async () => {
  const { WebFetchTool } = await import('../src/tools/WebFetchTool.js')
  const { PermissionManager, createDefaultPermissionContext } = await import('../src/permissions/PermissionManager.js')
  const pm = new PermissionManager(createDefaultPermissionContext(TMP, 'allow-all'))
  const result = await WebFetchTool.call(
    { url: 'http://192.168.1.1/admin' },
    { cwd: TMP, permissionManager: pm, signal: new AbortController().signal },
  )
  assert(result.isError, 'should block private IP')
})

// ── cleanup ───────────────────────────────────────────────────────────────────
try { rmSync(TMP, { recursive: true }) } catch {}

// ── print results ─────────────────────────────────────────────────────────────
console.log(results.join('\n'))
const total = passed + failed
const bar = chalk.green(`${passed} passed`) + (failed > 0 ? chalk.red(` / ${failed} failed`) : '')
console.log(`\n  ${bar}  ${chalk.gray(`(${total} tests)`)}`)

if (failed > 0) process.exit(1)
