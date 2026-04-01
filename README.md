# local-code-assistant

一个本地运行的 AI 代码助手 CLI，架构深度参考 [Claude Code](https://github.com/guguroro/claude-code) 的设计模式，基于 Anthropic API 构建。

## 特性

- **交互式 REPL**：readline 终端界面，支持历史记录和斜杠命令
- **5 个内置工具**：ReadFile / WriteFile / Bash / Glob / Grep
- **权限系统**：三种模式（ask/allow-all/deny-dangerous），危险操作前弹出确认
- **Hooks 系统**：PreToolCall / PostToolCall / SessionStart / SessionEnd / OnError 钩子
- **会话持久化**：JSON 文件存储，支持恢复历史对话
- **Git 上下文**：启动时自动注入当前分支、diff 和最近提交
- **任务管理**：后台任务生命周期跟踪，防止孤儿进程
- **成本追踪**：每次回合显示 token 用量和 USD 费用
- **CLAUDE.md 支持**：自动读取项目根目录的 `CLAUDE.md` / `AGENTS.md` 作为系统提示

## 快速开始

```bash
# 1. 安装依赖
npm install

# 2. 配置 API key
cp .env.example .env
# 编辑 .env，填入 ANTHROPIC_API_KEY

# 3. 在当前目录运行
npm run dev

# 或指定目录
npm run dev -- ~/my-project

# 构建后运行
npm run build && npm start
```

## 命令行参数

```
code-assistant [options] [directory]

Options:
  --model <model>       指定模型 (默认: claude-opus-4-5)
  --mode <mode>         权限模式: ask | allow-all | deny-dangerous (默认: ask)
  --resume <id>         恢复历史会话（ID 前缀即可）
  --debug               启用调试日志
  --help, -h            显示帮助
```

## REPL 斜杠命令

| 命令 | 说明 |
|------|------|
| `/help` | 显示帮助 |
| `/clear` | 清屏 |
| `/new` | 新建会话 |
| `/sessions` | 列出最近 10 个会话 |
| `/resume <id>` | 恢复指定会话 |
| `/session` | 显示当前会话信息 |
| `/cost` | 显示本次 API 费用 |
| `/tools` | 列出所有可用工具 |
| `/exit` | 退出 |

## Hooks 配置

在项目根目录创建 `.assistant-hooks.json`：

```json
{
  "PostToolCall": [
    {
      "matcher": "WriteFile",
      "hooks": [
        {
          "type": "command",
          "command": "npx prettier --write $HOOK_TOOL_INPUT_PATH 2>/dev/null || true",
          "statusMessage": "Auto-formatting...",
          "async": true
        }
      ]
    }
  ],
  "SessionStart": [
    {
      "hooks": [
        {
          "type": "command",
          "command": "echo \"Session started: $HOOK_SESSION_ID\" >> ~/.assistant_log",
          "async": true,
          "once": true
        }
      ]
    }
  ]
}
```

Hook 类型：
- `command`：运行 shell 命令（支持 `async`、`asyncRewake`、`once`、`if` 过滤）
- `http`：POST JSON payload 到指定 URL（支持 header env var 插值）

## 权限模式

| 模式 | 行为 |
|------|------|
| `ask` | 每次危险操作前询问（`y/N/a`） |
| `allow-all` | 自动允许所有操作（适合脚本/CI） |
| `deny-dangerous` | 自动拒绝所有写入/执行操作 |

## 项目结构

```
src/
├── main.ts                  # 入口：CLI 参数解析、Node 版本检查、API key 验证
├── engine/
│   ├── QueryEngine.ts       # 核心对话引擎：多回合 agentic loop
│   └── types.ts             # 共享类型定义
├── tools/
│   ├── Tool.ts              # Tool 类型 + toolsToAPIFormat
│   ├── ReadFileTool.ts      # 带行号显示的文件读取
│   ├── WriteFileTool.ts     # 文件创建/覆写
│   ├── BashTool.ts          # Shell 命令执行（带黑名单保护）
│   ├── GlobTool.ts          # 文件 glob 搜索（按修改时间排序）
│   └── GrepTool.ts          # 内容正则搜索（优先用 ripgrep）
├── permissions/
│   └── PermissionManager.ts # 权限上下文 + 交互式确认 prompt
├── hooks/
│   ├── types.ts             # HookEvent / HooksConfig 类型
│   └── HookRunner.ts        # Matcher 过滤 + command/http hook 执行
├── tasks/
│   └── TaskManager.ts       # 任务状态机 + 生命周期管理
├── session/
│   └── SessionStorage.ts    # JSON 文件会话持久化
├── context/
│   └── SystemContext.ts     # Git 状态 + CLAUDE.md 注入系统提示
├── repl/
│   └── Repl.ts              # readline REPL + 斜杠命令 + 流式输出渲染
└── utils/
    ├── cost.ts              # Token 用量 + USD 成本计算
    └── logger.ts            # 结构化日志（含 NoPII diagnostic 模式）
```

## Claude Code 参考点对照表

| 本项目模块 | 参考自 Claude Code |
|-----------|-------------------|
| `QueryEngine.ts` | `src/QueryEngine.ts`：对话引擎抽象、submitMessage、permissionDenials 追踪 |
| `Tool.ts` 类型 | `src/Tool.ts`：`Tool<>` 范型、`isReadOnly`/`isDestructive`、`maxResultSizeChars` |
| `PermissionManager.ts` | `src/Tool.ts` `ToolPermissionContext`、`src/utils/permissions/permissionSetup.ts` |
| `HookRunner.ts` + `types.ts` | `src/schemas/hooks.ts`：discriminated union、matcher/if 过滤、once/async/asyncRewake |
| `TaskManager.ts` | `src/Task.ts`：TaskType/TaskStatus、`isTerminalTaskStatus`、base-36 ID 生成 |
| `SessionStorage.ts` | `src/utils/sessionStorage.ts`：recordTranscript、flushSessionStorage |
| `SystemContext.ts` | `src/context.ts`：getGitStatus（parallel 命令 + 2000 char 截断）、getUserContext |
| `cost.ts` | `src/cost-tracker.ts`：updateUsage、formatCost |
| `Repl.ts` | `src/replLauncher.tsx`、`src/interactiveHelpers.tsx`、`src/history.ts` |
| `BashTool.ts` 黑名单 | `src/tools/` Bash 工具安全封装 |
| `ReadFileTool.ts` 行号格式 | `src/tools/` Read 工具输出格式 |
| `GlobTool.ts` 按 mtime 排序 | `src/tools/` Glob 工具行为 |
| `main.ts` Node 版本检查 | `src/setup.ts` 第 70-78 行 |
| `logger.ts` NoPII 模式 | `src/utils/diagLogs.ts` logForDiagnosticsNoPII |

## 扩展工具

实现 `Tool<InputSchema>` 接口即可注册新工具：

```typescript
import { z } from 'zod'
import type { Tool } from './tools/Tool.js'

const InputSchema = z.object({
  query: z.string().describe('Search query'),
})

export const MyTool: Tool<typeof InputSchema> = {
  name: 'MyTool',
  inputSchema: InputSchema,
  maxResultSizeChars: 10_000,
  description: (input) => `Do something with: ${input.query}`,
  isReadOnly: () => true,
  async call(input, options) {
    return { output: `Result for: ${input.query}` }
  },
}
```

然后在 `src/repl/Repl.ts` 的 `tools` 数组里加入 `MyTool`。

## License

MIT
