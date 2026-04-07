# local-code-assistant

A fully local, terminal-based AI coding agent built in TypeScript.  
Architecture deeply inspired by [Claude Code](https://github.com/anthropics/claude-code) — agentic loop, tool system, permission model, context management, and more.

Supports **DeepSeek · OpenAI · Anthropic** — swap with one env var.

---

## Features

| Category | What it does |
|----------|-------------|
| **Agentic loop** | Autonomous multi-turn `while` loop: AI decides the next tool call, executes it, feeds results back, repeats until done |
| **Real-time streaming** | Token-by-token output for both Anthropic and OpenAI-compatible APIs; tool-call JSON fragments accumulated across chunks |
| **9 built-in tools** | ReadFile · WriteFile · StrReplace · Bash · Glob · Grep · Git · WebFetch · SpawnAgent |
| **Permission system** | 9-layer decision chain: hardcoded bans → always-allow → session cache → `.assistant-rules.json` → mode → headless guard → read-only fast-path → user prompt |
| **Bash risk analysis** | Pre-execution command analysis: strips `timeout`/`sudo` wrappers, classifies risk (low/medium/high/critical), color-coded prompt |
| **Context compaction** | Round-based grouping → LLM summarises older rounds when token count exceeds threshold; keeps recent N rounds intact |
| **Persistent memory** | Per-project `MEMORY.md` injected into system prompt each session; auto-extracted and saved on exit |
| **File history & undo** | SHA256-named snapshots before every write; `/undo` restores all files changed in the last turn |
| **Multi-agent** | `SpawnAgent` tool spawns isolated sub-agents; `--coordinator` mode decomposes tasks into Research→Synthesis→Implementation→Verification with parallel dispatch |
| **Prompt cache** | Injects `cache_control: ephemeral` on system prompt + last user message (Anthropic) — ~90 % cost reduction on repeated prefixes |
| **Rate-limit retry** | Exponential backoff + jitter + `Retry-After` header parsing for 429/503 errors |
| **Hooks system** | `PreToolCall / PostToolCall / SessionStart / SessionEnd / OnError` — `command` or `http` hooks with matcher/if filters |
| **Session persistence** | JSON-stored sessions, resumable by ID prefix |
| **Git context** | Branch, diff, recent commits injected into system prompt automatically |
| **Cost tracking** | Per-turn token usage + USD cost, including Anthropic cache read/write tokens |
| **VS Code extension** | One-script install (`vscode-extension/install.ps1`); status-bar button, `Ctrl+Shift+A/F/S` shortcuts, right-click menu |

---

## Quick Start

```bash
# 1. Install dependencies
npm install

# 2. Configure API key
cp .env.example .env
# Edit .env — set DEEPSEEK_API_KEY or ANTHROPIC_API_KEY or OPENAI_API_KEY

# 3. Run in current directory
npm run dev

# Run in a specific project directory
npm run dev -- /path/to/my-project

# Build and run compiled version
npm run build && npm start
```

**Node.js 18+ required.**

---

## CLI Options

```
npx tsx src/main.ts [options] [directory]

Options:
  --model <model>       Override model (e.g. deepseek-chat, gpt-4o, claude-opus-4-5)
  --mode <mode>         Permission mode: ask | allow-all | deny-dangerous  (default: ask)
  --resume <id>         Resume a previous session by ID prefix
  --coordinator         Enable coordinator mode (multi-agent task decomposition)
  --no-memory           Disable automatic memory injection
  --debug               Enable debug logging
  --help, -h            Show help
```

---

## REPL Slash Commands

| Command | Description |
|---------|-------------|
| `/help` | Show all commands |
| `/clear` | Clear screen |
| `/new` | Start a new session |
| `/sessions` | List recent sessions |
| `/resume <id>` | Resume a session |
| `/session` | Show current session info + token estimate |
| `/cost` | Show API cost so far |
| `/tools` | List available tools |
| `/compact` | Manually compress context window |
| `/undo` | Restore files to state before last turn |
| `/history` | Show file change history |
| `/memory` | Show project MEMORY.md content |
| `/remember` | Extract and save memories from this session |
| `/memory-clear` | Delete project memory file |
| `/memory-edit` | Open MEMORY.md in $EDITOR |
| `/exit` | Quit |

---

## Provider Setup

The provider is **auto-detected** based on which key is set in `.env`:

| Provider | Env var | Default model |
|----------|---------|---------------|
| DeepSeek | `DEEPSEEK_API_KEY` | `deepseek-chat` |
| Anthropic | `ANTHROPIC_API_KEY` | `claude-opus-4-5` |
| OpenAI | `OPENAI_API_KEY` | `gpt-4o` |
| Any OpenAI-compat | `OPENAI_COMPAT_KEY` + `OPENAI_COMPAT_BASE_URL` | set via `OPENAI_COMPAT_MODEL` |

If multiple keys are set, priority: DeepSeek → Anthropic → OpenAI → OpenAI-compat.

---

## Auto-Approve Rules

Create `.assistant-rules.json` in the project root to skip manual approval for known-safe operations:

```json
{
  "allow": [
    { "pattern": "git status",  "tool": "Git",  "comment": "always allow read-only git" },
    { "pattern": "git diff*",   "tool": "Git" },
    { "pattern": "npm test*",   "tool": "Bash" }
  ],
  "deny": [
    { "pattern": "*force*push*", "tool": "Git", "comment": "never force-push" },
    { "pattern": "*prod*",       "comment": "nothing touching prod" }
  ]
}
```

Deny rules take precedence. Patterns support `*` glob wildcards.

---

## Hooks

Create `.assistant-hooks.json` in the project root:

```json
{
  "PostToolCall": [
    {
      "matcher": "WriteFile",
      "hooks": [
        {
          "type": "command",
          "command": "npx prettier --write $HOOK_TOOL_INPUT_PATH 2>/dev/null || true",
          "async": true
        }
      ]
    }
  ]
}
```

Hook types: `command` (shell) · `http` (POST JSON).  
Lifecycle events: `SessionStart` · `PreToolCall` · `PostToolCall` · `OnError` · `SessionEnd`.

---

## VS Code / Cursor Extension

```powershell
# Install once — works for both VS Code and Cursor
powershell -ExecutionPolicy Bypass -File vscode-extension/install.ps1

# Then in the editor: Ctrl+Shift+P → "Developer: Reload Window"
```

| Shortcut | Action |
|----------|--------|
| `Ctrl+Shift+A` | Open / focus the assistant terminal |
| `Ctrl+Shift+F` | Ask about the current file |
| `Ctrl+Shift+S` | Ask about selected code |

Right-click in the editor also adds **Ask About File** and **Ask About Selection**.

---

## Project Structure

```
src/
├── main.ts                    # Entry: CLI arg parsing, Node version guard, API key check
├── engine/
│   ├── QueryEngine.ts         # Agentic loop: streaming, tool dispatch, compaction, memory
│   └── types.ts               # Shared types (Message, TokenUsage, etc.)
├── providers/
│   ├── types.ts               # LLMProvider interface (chat + buildToolResultMessage)
│   ├── AnthropicProvider.ts   # Streaming + prompt cache + retry
│   ├── OpenAICompatProvider.ts# Streaming with tool-call fragment accumulation + retry
│   └── index.ts               # Auto-detect provider from env
├── tools/
│   ├── Tool.ts                # Tool<T> interface + toolsToAPIFormat
│   ├── ReadFileTool.ts        # Line-numbered file reads
│   ├── WriteFileTool.ts       # File create/overwrite with backup
│   ├── StrReplaceTool.ts      # Targeted string replacement with uniqueness check
│   ├── BashTool.ts            # Shell execution: banned patterns + risk analysis
│   ├── GlobTool.ts            # File glob (sorted by mtime)
│   ├── GrepTool.ts            # Regex search: ripgrep → grep → Node.js fallback
│   ├── GitTool.ts             # Git status/diff/log/add/commit/branch/stash/restore
│   ├── WebFetchTool.ts        # URL fetch with SSRF protection + HTML→text
│   └── AgentTool.ts           # SpawnAgent: isolated sub-agent with depth limit
├── permissions/
│   ├── PermissionManager.ts   # 9-layer permission decision chain
│   └── AutoApprove.ts         # .assistant-rules.json allow/deny rule engine
├── compact/
│   └── ContextCompactor.ts    # Round-based grouping + LLM summarisation
├── memory/
│   └── MemoryManager.ts       # MEMORY.md persistence, injection, extraction
├── history/
│   └── FileHistory.ts         # SHA256-named snapshots + undo
├── coordinator/
│   └── Coordinator.ts         # Multi-agent coordinator prompt + parallel dispatch
├── hooks/
│   ├── types.ts               # HookEvent / HooksConfig discriminated union
│   └── HookRunner.ts          # Matcher/if filter + command/http execution
├── context/
│   └── SystemContext.ts       # Git status + CLAUDE.md injection
├── session/
│   └── SessionStorage.ts      # JSON session persistence
├── tasks/
│   └── TaskManager.ts         # Background task lifecycle (base-36 secure IDs)
├── repl/
│   └── Repl.ts                # readline REPL + slash commands + event renderer
└── utils/
    ├── cost.ts                # Token usage + USD cost calculation
    ├── retry.ts               # withRetry: exponential backoff + Retry-After parsing
    └── logger.ts              # Structured debug/error logging

vscode-extension/
├── extension.js               # VS Code/Cursor extension (status bar + commands)
├── package.json               # Extension manifest
└── install.ps1                # One-command installer
```

---

## Claude Code Reference

Key patterns referenced from [Claude Code](https://github.com/anthropics/claude-code):

| This project | Claude Code reference |
|---|---|
| `QueryEngine.ts` agentic loop | `src/query.ts` queryLoop, State machine, transitions |
| Streaming `onTextDelta` callback | `src/query.ts` streaming text delta events |
| `LLMProvider.buildToolResultMessage` | Tool result format abstraction across providers |
| Prompt cache `cache_control` injection | System prompt + last user message cache marking |
| `ContextCompactor` round grouping | `src/services/compact/grouping.ts` groupMessagesByApiRound |
| `MemoryManager` MEMORY.md | `src/memdir/memdir.ts` buildMemoryPrompt |
| `FileHistory` SHA256 backup naming | `src/utils/fileHistory.ts` getBackupFileName |
| `AutoApprove` rules | `src/utils/permissions/permissions.ts` deny-first ordering |
| `BashTool` risk analysis | `src/tools/BashTool/bashPermissions.ts` stripSafeWrappers + checkSemantics |
| `withRetry` exponential backoff | `src/services/api/withRetry.ts` |
| `TaskManager` base-36 IDs | `src/Task.ts` secure task ID generation |
| `SystemContext` git injection | `src/context.ts` getGitStatus parallel commands |

---

## License

MIT
