// @ts-check
/**
 * VS Code Extension — local-code-assistant
 *
 * Bridges the CLI-based REPL assistant into VS Code via integrated terminal.
 * No rewrite of core logic needed — extension acts as a smart launcher.
 *
 * Features:
 *  1. Status bar button: click to open/focus the assistant terminal
 *  2. "Open Code Assistant"          Ctrl+Shift+A
 *  3. "Ask About Current File"       Ctrl+Shift+F  → injects file path + content summary
 *  4. "Ask About Selection"          Ctrl+Shift+S  → injects selected code with language
 *  5. Right-click context menu on editor
 *  6. Auto-detect project path from settings or __dirname
 */

const vscode = require('vscode')
const path = require('path')
const fs = require('fs')
const os = require('os')

// ── Terminal management ───────────────────────────────────────────────────────

/** @type {vscode.Terminal | null} */
let assistantTerminal = null

/**
 * Get or create the assistant terminal.
 * Reuses an existing terminal if still alive (avoids duplicate sessions).
 */
function getOrCreateTerminal(workspacePath) {
  // Check if existing terminal is still alive
  if (assistantTerminal) {
    const alive = vscode.window.terminals.find(t => t === assistantTerminal)
    if (alive) return assistantTerminal
  }

  assistantTerminal = vscode.window.createTerminal({
    name: '🤖 Code Assistant',
    cwd: workspacePath,
    iconPath: new vscode.ThemeIcon('robot'),
    env: buildEnv(),
  })

  return assistantTerminal
}

/**
 * Build environment variables for the terminal.
 * Merges VS Code settings with process.env.
 */
function buildEnv() {
  const config = vscode.workspace.getConfiguration('codeAssistant')
  const model = config.get('model')
  const mode = config.get('permissionMode')

  /** @type {Record<string, string>} */
  const env = {}
  if (model) env['ASSISTANT_MODEL'] = model
  if (mode) env['PERMISSION_MODE'] = mode
  return env
}

// ── Project path resolution ───────────────────────────────────────────────────

function resolveProjectPath() {
  const config = vscode.workspace.getConfiguration('codeAssistant')
  const configured = config.get('projectPath')

  if (configured && fs.existsSync(configured)) return configured

  // Auto-detect: extension is in <project>/vscode-extension/, so go up one level
  const fromExtension = path.dirname(__dirname)
  if (fs.existsSync(path.join(fromExtension, 'src', 'main.ts'))) return fromExtension

  // Fallback: look for local-code-assistant in common locations
  const candidates = [
    path.join(os.homedir(), 'local-code-assistant'),
    path.join(os.homedir(), 'projects', 'local-code-assistant'),
    'D:\\local-code-assistant',
    'C:\\local-code-assistant',
  ]
  for (const c of candidates) {
    if (fs.existsSync(path.join(c, 'src', 'main.ts'))) return c
  }

  return null
}

function getWorkspaceCwd() {
  const folders = vscode.workspace.workspaceFolders
  return folders?.[0]?.uri.fsPath ?? os.homedir()
}

// ── Launch command ────────────────────────────────────────────────────────────

function buildLaunchCommand(projectPath, workspaceCwd, extraArgs = '') {
  const config = vscode.workspace.getConfiguration('codeAssistant')
  const mode = config.get('permissionMode') ?? 'ask'

  // Use npx tsx for dev, or node dist/main.js if built
  const mainTs = path.join(projectPath, 'src', 'main.ts')
  const mainJs = path.join(projectPath, 'dist', 'main.js')

  let runner
  if (fs.existsSync(mainTs)) {
    runner = `npx tsx "${mainTs}"`
  } else if (fs.existsSync(mainJs)) {
    runner = `node "${mainJs}"`
  } else {
    throw new Error(`Cannot find main.ts or dist/main.js in: ${projectPath}`)
  }

  return `${runner} --mode ${mode} "${workspaceCwd}"${extraArgs}`
}

// ── Status bar ────────────────────────────────────────────────────────────────

/** @type {vscode.StatusBarItem} */
let statusBarItem

function createStatusBar(context) {
  statusBarItem = vscode.window.createStatusBarItem(
    vscode.StatusBarAlignment.Right,
    100,
  )
  statusBarItem.command = 'codeAssistant.open'
  statusBarItem.text = '$(robot) Assistant'
  statusBarItem.tooltip = 'Open Code Assistant (Ctrl+Shift+A)'
  statusBarItem.show()
  context.subscriptions.push(statusBarItem)
}

function setStatusBarRunning(running) {
  if (!statusBarItem) return
  statusBarItem.text = running ? '$(sync~spin) Assistant' : '$(robot) Assistant'
  statusBarItem.backgroundColor = running
    ? new vscode.ThemeColor('statusBarItem.warningBackground')
    : undefined
}

// ── Commands ──────────────────────────────────────────────────────────────────

async function cmdOpen() {
  const projectPath = resolveProjectPath()
  if (!projectPath) {
    const choice = await vscode.window.showErrorMessage(
      'Cannot find local-code-assistant. Set the path in settings.',
      'Open Settings',
    )
    if (choice === 'Open Settings') {
      vscode.commands.executeCommand(
        'workbench.action.openSettings',
        'codeAssistant.projectPath',
      )
    }
    return
  }

  const cwd = getWorkspaceCwd()
  const terminal = getOrCreateTerminal(projectPath)
  terminal.show(false) // false = don't steal focus from editor

  // Only send launch command if terminal was just created (fresh)
  const wasNew = vscode.window.terminals.find(t => t === assistantTerminal)
  if (wasNew) {
    try {
      const cmd = buildLaunchCommand(projectPath, cwd)
      terminal.sendText(cmd)
      setStatusBarRunning(true)
    } catch (err) {
      vscode.window.showErrorMessage(`Failed to launch assistant: ${err.message}`)
    }
  }
}

async function cmdAskAboutFile() {
  const editor = vscode.window.activeTextEditor
  if (!editor) {
    vscode.window.showWarningMessage('No active file open.')
    return
  }

  const projectPath = resolveProjectPath()
  if (!projectPath) { await cmdOpen(); return }

  const filePath = editor.document.uri.fsPath
  const lang = editor.document.languageId
  const lineCount = editor.document.lineCount
  const relPath = vscode.workspace.asRelativePath(filePath)

  // Build a context-rich prompt
  const prompt = await vscode.window.showInputBox({
    prompt: `Ask about ${relPath} (${lang}, ${lineCount} lines)`,
    placeHolder: 'e.g. "Explain this file" or "Add error handling to the main function"',
    value: '',
  })

  if (prompt === undefined) return // user cancelled

  const cwd = getWorkspaceCwd()
  const terminal = getOrCreateTerminal(projectPath)
  terminal.show(false)

  // If terminal looks fresh (no scrollback yet), launch the assistant first
  const fullPrompt = prompt.trim()
    ? `${prompt.trim()} (file: ${filePath})`
    : `Please read and explain ${filePath}`

  // Escape the prompt for terminal (handle quotes)
  const escaped = fullPrompt.replace(/"/g, '\\"')
  terminal.sendText(`# Context: ${relPath}`)
  terminal.sendText(escaped)
}

async function cmdAskAboutSelection() {
  const editor = vscode.window.activeTextEditor
  if (!editor || editor.selection.isEmpty) {
    vscode.window.showWarningMessage('No text selected.')
    return
  }

  const projectPath = resolveProjectPath()
  if (!projectPath) { await cmdOpen(); return }

  const selection = editor.document.getText(editor.selection)
  const lang = editor.document.languageId
  const filePath = vscode.workspace.asRelativePath(editor.document.uri.fsPath)
  const startLine = editor.selection.start.line + 1
  const endLine = editor.selection.end.line + 1

  const prompt = await vscode.window.showInputBox({
    prompt: `Ask about selected ${lang} code (lines ${startLine}-${endLine} of ${filePath})`,
    placeHolder: 'e.g. "Refactor this" or "Explain what this does" or "Find bugs"',
    value: 'Explain what this code does',
  })

  if (prompt === undefined) return

  const terminal = getOrCreateTerminal(projectPath)
  terminal.show(false)

  // Build prompt with code block
  const truncated = selection.length > 2000
    ? selection.slice(0, 2000) + '\n... (truncated)'
    : selection

  const fullPrompt = [
    prompt,
    ``,
    `File: ${filePath} (lines ${startLine}-${endLine})`,
    `\`\`\`${lang}`,
    truncated,
    `\`\`\``,
  ].join('\n')

  // Send as multi-line — VS Code terminal handles this fine
  terminal.sendText(fullPrompt)
}

async function cmdSendToAssistant() {
  const prompt = await vscode.window.showInputBox({
    prompt: 'Send a message to the assistant',
    placeHolder: 'e.g. "Run the tests" or "Show git status"',
  })
  if (!prompt) return

  const terminal = getOrCreateTerminal(resolveProjectPath() ?? getWorkspaceCwd())
  terminal.show(false)
  terminal.sendText(prompt)
}

// ── Activation ────────────────────────────────────────────────────────────────

/**
 * @param {vscode.ExtensionContext} context
 */
function activate(context) {
  console.log('[CodeAssistant] Extension activated')

  // Status bar
  createStatusBar(context)

  // Register commands
  context.subscriptions.push(
    vscode.commands.registerCommand('codeAssistant.open', cmdOpen),
    vscode.commands.registerCommand('codeAssistant.askAboutFile', cmdAskAboutFile),
    vscode.commands.registerCommand('codeAssistant.askAboutSelection', cmdAskAboutSelection),
    vscode.commands.registerCommand('codeAssistant.sendToAssistant', cmdSendToAssistant),
  )

  // Clean up terminal reference when user closes it
  context.subscriptions.push(
    vscode.window.onDidCloseTerminal(t => {
      if (t === assistantTerminal) {
        assistantTerminal = null
        setStatusBarRunning(false)
      }
    }),
  )

  // Auto-open on startup if configured
  const config = vscode.workspace.getConfiguration('codeAssistant')
  if (config.get('autoOpenOnStartup')) {
    // Delay slightly to let VS Code finish loading
    setTimeout(() => cmdOpen(), 2000)
  }

  // Show welcome notification on first install
  const hasShownWelcome = context.globalState.get('shownWelcome')
  if (!hasShownWelcome) {
    context.globalState.update('shownWelcome', true)
    vscode.window.showInformationMessage(
      '🤖 Code Assistant installed! Press Ctrl+Shift+A to open.',
      'Open Now',
      'Configure',
    ).then(choice => {
      if (choice === 'Open Now') cmdOpen()
      if (choice === 'Configure') {
        vscode.commands.executeCommand('workbench.action.openSettings', 'codeAssistant')
      }
    })
  }
}

function deactivate() {
  assistantTerminal?.dispose()
}

module.exports = { activate, deactivate }
