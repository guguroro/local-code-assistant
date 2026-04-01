/**
 * DeepSeek real API test — sends a coding task and prints the result.
 * Usage: npx tsx test/deepseek-test.ts
 */

import 'dotenv/config'
import chalk from 'chalk'
import { mkdirSync } from 'fs'
import { join, resolve } from 'path'
import { tmpdir } from 'os'
import { QueryEngine } from '../src/engine/QueryEngine.js'
import { createSession } from '../src/session/SessionStorage.js'
import { PermissionManager, createDefaultPermissionContext } from '../src/permissions/PermissionManager.js'
import { ReadFileTool } from '../src/tools/ReadFileTool.js'
import { WriteFileTool } from '../src/tools/WriteFileTool.js'
import { BashTool } from '../src/tools/BashTool.js'
import { GlobTool } from '../src/tools/GlobTool.js'
import { GrepTool } from '../src/tools/GrepTool.js'

// ── Setup ─────────────────────────────────────────────────────────────────────
const TMP = join(tmpdir(), 'deepseek-test-' + Date.now())
mkdirSync(TMP, { recursive: true })
process.env['SESSION_DIR'] = join(TMP, 'sessions')

const session = createSession(TMP, process.env['ASSISTANT_MODEL'] ?? 'deepseek-chat')
const tools = [ReadFileTool, WriteFileTool, BashTool, GlobTool, GrepTool]
const permManager = new PermissionManager(createDefaultPermissionContext(TMP, 'allow-all'))

const engine = new QueryEngine({ session, tools, permissionManager: permManager })

// ── Pretty print helpers ──────────────────────────────────────────────────────
function hr(label = '') {
  const line = '─'.repeat(60)
  console.log(label ? chalk.gray(`\n${line} ${label} `+ '─'.repeat(Math.max(0, 60 - label.length - 1))) : chalk.gray('\n' + line))
}

function printHeader() {
  console.log(chalk.bold.cyan('\n  DeepSeek Code Assistant — Live Test'))
  console.log(chalk.gray(`  Provider: ${chalk.white(engine.providerName)}`))
  console.log(chalk.gray(`  Model:    ${chalk.white(session.model)}`))
  console.log(chalk.gray(`  WorkDir:  ${chalk.white(TMP)}`))
}

// ── Test task ─────────────────────────────────────────────────────────────────
async function runTask(taskName: string, prompt: string) {
  hr(taskName)
  console.log(chalk.gray('  Prompt: ') + chalk.white(prompt))
  hr()
  console.log()

  let totalInputTokens = 0
  let totalOutputTokens = 0
  let toolCallCount = 0

  for await (const event of engine.submitMessage(prompt)) {
    switch (event.type) {
      case 'text_delta':
        process.stdout.write(chalk.white(event.text))
        break

      case 'tool_start':
        console.log()
        process.stdout.write(chalk.cyan(`  ⚙  ${event.toolName}`) + chalk.gray(' ...'))
        toolCallCount++
        break

      case 'tool_end': {
        const icon = event.isError ? chalk.red('✗') : chalk.green('✓')
        const preview = event.output.slice(0, 100).replace(/\n/g, ' ')
        process.stdout.write('\r' + ' '.repeat(50) + '\r')
        console.log(`  ${icon} ${chalk.cyan(event.toolName)}  ${chalk.gray(preview)}`)
        break
      }

      case 'turn_end':
        totalInputTokens += event.usage.inputTokens
        totalOutputTokens += event.usage.outputTokens
        break

      case 'error':
        console.log()
        console.log(chalk.red(`\n  ✗ Error: ${event.message}`))
        break
    }
  }

  console.log()
  hr()
  console.log(
    chalk.gray(`  Tokens: ${totalInputTokens} in / ${totalOutputTokens} out`) +
    (toolCallCount > 0 ? chalk.gray(`  |  Tool calls: ${toolCallCount}`) : '') +
    (engine.totalCostUSD > 0 ? chalk.yellow(`  |  Cost: $${engine.totalCostUSD.toFixed(5)}`) : '')
  )
}

// ── Run tests ─────────────────────────────────────────────────────────────────
printHeader()

// Task 1: 纯代码生成（不调用工具）
await runTask(
  'TASK 1 — 代码生成',
  '用 TypeScript 写一个 retry 工具函数，支持：最大重试次数、指数退避、自定义错误判断函数。要求完整实现，包含类型定义和 JSDoc 注释。'
)

// Task 2: 使用工具 — 写文件 + 验证
await runTask(
  'TASK 2 — 写文件 + 验证',
  `帮我完成以下步骤：
1. 在当前目录写一个文件 utils/debounce.ts，实现一个 debounce 函数（TypeScript，含类型）
2. 再写一个 utils/throttle.ts，实现 throttle 函数
3. 最后列出 utils/ 目录下的文件，确认两个文件都已创建`
)

// Task 3: 代码审查 — 读项目文件
await runTask(
  'TASK 3 — 代码审查（读取项目自身文件）',
  `读取 ${resolve(process.cwd(), 'src/permissions/PermissionManager.ts')} 这个文件，
然后指出：
1. 这个模块的核心职责
2. 当前实现有哪些可以改进的地方（安全性、可扩展性、健壮性）
3. 给出1个具体的改进建议并写出改进后的代码片段`
)

console.log(chalk.bold.green('\n  ✓ 所有测试完成\n'))
