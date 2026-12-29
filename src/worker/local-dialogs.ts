import { execFile, spawn } from 'node:child_process'
import { constants, existsSync, lstatSync, readdirSync, readFileSync, appendFileSync, realpathSync } from 'node:fs'
import { access, lstat } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { promisify } from 'node:util'
import type { OrcaWorkerApi } from 'orca/worker'
import type { EditorMode } from '../shared/types.ts'

const execFileAsync = promisify(execFile)

export function expandLocalPath(inputPath: string): string {
  const trimmed = inputPath.trim()
  if (!trimmed) return trimmed
  if (trimmed === '~') return os.homedir()
  if (trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(2))
  }
  return trimmed
}

export function defaultDownloadDirectory(configuredDir?: string): string {
  if (configuredDir && configuredDir.trim()) {
    return expandLocalPath(configuredDir)
  }
  return path.join(os.homedir(), 'Downloads', 'ssh-manager')
}

export interface LocalDialogAdapter {
  pickFiles(options?: { multiple?: boolean; title?: string; defaultDir?: string }): Promise<{
    cancelled: boolean
    paths: string[]
    error?: string
    fallbackRequired?: boolean
  }>
  pickFolder(options?: { title?: string; defaultDir?: string }): Promise<{
    cancelled: boolean
    path?: string
    error?: string
    fallbackRequired?: boolean
  }>
  openInEditor(options: {
    orca: OrcaWorkerApi
    localPath: string
    editorMode: EditorMode
    customEditorCommand?: string
  }): Promise<{ editorUsed: string; warning?: string }>
  openWithSystem?(localPath: string, kind?: 'file' | 'folder' | 'any'): Promise<{ command: string; resolvedPath: string }>
}

export interface LinuxDisplayProbeDeps {
  platform?: NodeJS.Platform
  uid?: number
  readdir?: (dirPath: string) => string[]
  lstat?: (targetPath: string) => { isDirectory(): boolean; isSocket(): boolean; uid?: number }
  exists?: (targetPath: string) => boolean
}

export interface LinuxGuiEnvCandidate {
  env: NodeJS.ProcessEnv
  source: 'current' | 'probed-wayland' | 'probed-x11'
}

const DISPLAY_ERROR_RE =
  /failed to open display|cannot open display|unable to init server|could not connect to (?:display|wayland)|no protocol specified|authorization required|gtk-warning[^\n]*display|cannot connect to x server/i

function isUnavailableCode(err: unknown): boolean {
  const code = (err as NodeJS.ErrnoException | null)?.code
  return code === 'ENOENT' || code === 'EACCES' || code === 'EPERM' || code === 'ENOTDIR' || code === 'ETIMEDOUT'
}

export function isDialogDisplayOrUnavailableError(err: unknown): boolean {
  if (isUnavailableCode(err)) return true
  const e = err as { code?: unknown; stderr?: unknown; message?: unknown } | null
  if (typeof e?.code === 'number' && e.code !== 1) return true
  const text = `${String(e?.stderr ?? '')}\n${String(e?.message ?? '')}`
  return DISPLAY_ERROR_RE.test(text)
}

function isOwnedSocket(
  targetPath: string,
  uid: number | undefined,
  lstatFn: NonNullable<LinuxDisplayProbeDeps['lstat']>
): boolean {
  try {
    const st = lstatFn(targetPath)
    return st.isSocket() && (uid === undefined || st.uid === undefined || st.uid === uid)
  } catch {
    return false
  }
}

/**
 * Probes desktop Wayland/X11 sockets only when the current Linux process lacks
 * both DISPLAY and WAYLAND_DISPLAY (e.g. Orca's sanitized plugin worker env).
 */
export function buildLinuxGuiEnvCandidates(
  baseEnv: NodeJS.ProcessEnv = process.env,
  deps: LinuxDisplayProbeDeps = {}
): LinuxGuiEnvCandidate[] {
  const platform = deps.platform ?? process.platform
  if (platform !== 'linux') return [{ env: { ...baseEnv }, source: 'current' }]

  const hasWayland = Boolean(baseEnv.WAYLAND_DISPLAY?.trim())
  const hasDisplay = Boolean(baseEnv.DISPLAY?.trim())
  if (hasWayland || hasDisplay) {
    return [{ env: { ...baseEnv }, source: 'current' }]
  }

  const uid = deps.uid !== undefined ? deps.uid : typeof process.getuid === 'function' ? process.getuid() : undefined
  const readdirFn = deps.readdir ?? ((p) => readdirSync(p))
  const lstatFn = deps.lstat ?? ((p) => lstatSync(p))
  const existsFn = deps.exists ?? ((p) => existsSync(p))

  let runtimeDir = baseEnv.XDG_RUNTIME_DIR?.trim() || ''
  if (!runtimeDir && uid !== undefined) {
    const candidateRuntime = `/run/user/${uid}`
    try {
      const st = lstatFn(candidateRuntime)
      if (st.isDirectory() && (st.uid === undefined || st.uid === uid)) {
        runtimeDir = candidateRuntime
      }
    } catch {
      // ignore missing runtime dir
    }
  }

  const candidates: LinuxGuiEnvCandidate[] = []

  // Prefer direct Wayland sockets in XDG_RUNTIME_DIR (ignoring nested dirs like headless sway).
  if (runtimeDir) {
    try {
      const waylandNames = readdirFn(runtimeDir)
        .filter((name) => /^wayland-\d+$/.test(name))
        .filter((name) => isOwnedSocket(path.join(runtimeDir, name), uid, lstatFn))
        .sort((a, b) => {
          const lockA = existsFn(path.join(runtimeDir, `${a}.lock`)) ? 0 : 1
          const lockB = existsFn(path.join(runtimeDir, `${b}.lock`)) ? 0 : 1
          if (lockA !== lockB) return lockA - lockB
          return Number(a.slice('wayland-'.length)) - Number(b.slice('wayland-'.length))
        })
      for (const name of waylandNames) {
        candidates.push({
          env: { ...baseEnv, XDG_RUNTIME_DIR: runtimeDir, WAYLAND_DISPLAY: name },
          source: 'probed-wayland'
        })
      }
    } catch {
      // ignore unreadable runtime dir
    }
  }

  // Fallback to X11 sockets in /tmp/.X11-unix (ignore trailing '_' variants such as X1_).
  try {
    const x11Dir = '/tmp/.X11-unix'
    const displays = readdirFn(x11Dir)
      .filter((name) => /^X\d+$/.test(name))
      .filter((name) => isOwnedSocket(path.join(x11Dir, name), uid, lstatFn))
      .sort((a, b) => Number(a.slice(1)) - Number(b.slice(1)))
    for (const name of displays) {
      const env: NodeJS.ProcessEnv = { ...baseEnv, DISPLAY: `:${name.slice(1)}` }
      if (runtimeDir && !env.XDG_RUNTIME_DIR?.trim()) env.XDG_RUNTIME_DIR = runtimeDir
      candidates.push({ env, source: 'probed-x11' })
    }
  } catch {
    // ignore missing X11 socket dir
  }

  return candidates.length > 0 ? candidates : [{ env: { ...baseEnv }, source: 'current' }]
}

export function resolveLinuxGuiEnv(
  baseEnv: NodeJS.ProcessEnv = process.env,
  deps: LinuxDisplayProbeDeps = {}
): NodeJS.ProcessEnv {
  return buildLinuxGuiEnvCandidates(baseEnv, deps)[0].env
}

export const resolveGuiEnv = resolveLinuxGuiEnv

export function buildSystemOpenCommand(
  targetPath: string,
  platform: NodeJS.Platform = process.platform
): { command: string; args: string[] } {
  if (platform === 'darwin') return { command: '/usr/bin/open', args: [targetPath] }
  if (platform === 'linux') return { command: 'xdg-open', args: [targetPath] }
  if (platform === 'win32') return { command: 'explorer.exe', args: [targetPath] }
  throw new Error('当前系统不支持调用默认程序打开本地文件或目录')
}

export interface SystemOpenDeps {
  platform?: NodeJS.Platform
  env?: NodeJS.ProcessEnv
  probeDeps?: LinuxDisplayProbeDeps
  spawn?: (command: string, args: string[], env: NodeJS.ProcessEnv) => Promise<void>
}

export async function openPathWithSystemApp(
  targetPath: string,
  kind: 'file' | 'folder' | 'any' = 'any',
  deps: SystemOpenDeps = {}
): Promise<{ command: string; args: string[]; resolvedPath: string }> {
  if (!targetPath || !targetPath.trim()) throw new Error('本地路径不能为空')
  if (/[\0\r\n]/.test(targetPath)) throw new Error('本地路径包含非法字符')
  const expanded = expandLocalPath(targetPath)
  if (!path.isAbsolute(expanded)) throw new Error('本地路径必须为绝对路径')
  const resolvedPath = path.resolve(expanded)

  let st
  try {
    st = await lstat(resolvedPath)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') throw new Error(`本地${kind === 'folder' ? '目录' : '文件'}不存在：${resolvedPath}`)
    if (code === 'EACCES' || code === 'EPERM') throw new Error(`无权访问本地路径：${resolvedPath}`)
    throw new Error(`无法访问本地路径：${err instanceof Error ? err.message : String(err)}`)
  }
  if (st.isSymbolicLink()) {
    throw new Error(`拒绝通过符号链接打开本地路径：${resolvedPath}`)
  }
  if (kind === 'file' && !st.isFile()) {
    throw new Error(`目标不是普通文件：${resolvedPath}`)
  }
  if (kind === 'folder' && !st.isDirectory()) {
    throw new Error(`目标不是目录：${resolvedPath}`)
  }

  const platform = deps.platform ?? process.platform
  const { command, args } = buildSystemOpenCommand(resolvedPath, platform)
  const baseEnv = deps.env ?? process.env
  const env = platform === 'linux' ? resolveLinuxGuiEnv(baseEnv, deps.probeDeps) : baseEnv
  const launcher = deps.spawn ?? ((cmd, cmdArgs, cmdEnv) => spawnDetached(cmd, cmdArgs, cmdEnv))
  try {
    await launcher(command, args, env)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') {
      throw new Error(`未找到系统打开程序 ${command}，请确认已安装对应工具（Linux 需 xdg-utils）`)
    }
    throw new Error(`调用 ${command} 打开失败：${err instanceof Error ? err.message : String(err)}`)
  }
  return { command, args, resolvedPath }
}

export type ExecFileRunner = (
  file: string,
  args: string[],
  options: { env: NodeJS.ProcessEnv }
) => Promise<{ stdout: string; stderr?: string }>

export interface LinuxPickerOptions {
  kind: 'files' | 'folder'
  multiple?: boolean
  title: string
  defaultDir?: string
  env?: NodeJS.ProcessEnv
  probeDeps?: LinuxDisplayProbeDeps
  execFile?: ExecFileRunner
}

export async function runLinuxNativePicker(options: LinuxPickerOptions): Promise<{
  cancelled: boolean
  paths: string[]
  error?: string
  fallbackRequired?: boolean
}> {
  const execRunner: ExecFileRunner =
    options.execFile ??
    ((file, args, opts) => execFileAsync(file, args, { env: opts.env }) as Promise<{ stdout: string; stderr?: string }>)
  const candidates = buildLinuxGuiEnvCandidates(options.env ?? process.env, options.probeDeps)
  const expandedDir = options.defaultDir ? expandLocalPath(options.defaultDir) : ''
  const dirExists = (() => {
    if (!expandedDir) return false
    try {
      return lstatSync(expandedDir).isDirectory()
    } catch {
      return false
    }
  })()

  const zenityArgs =
    options.kind === 'folder'
      ? [
          '--file-selection',
          '--directory',
          `--title=${options.title}`,
          ...(dirExists ? [`--filename=${expandedDir.endsWith('/') ? expandedDir : expandedDir + '/'}`] : [])
        ]
      : [
          '--file-selection',
          `--title=${options.title}`,
          '--separator=\n',
          ...(options.multiple ? ['--multiple'] : []),
          ...(expandedDir ? [`--filename=${expandedDir.endsWith('/') ? expandedDir : expandedDir + '/'}`] : [])
        ]

  const startDir = dirExists ? expandedDir : os.homedir()
  const kdialogArgs =
    options.kind === 'folder'
      ? ['--getexistingdirectory', startDir, '--title', options.title]
      : options.multiple
        ? ['--getopenfilename', startDir, '--multiple', '--separate-output', '--title', options.title]
        : ['--getopenfilename', startDir, '--title', options.title]

  const tools: { cmd: string; args: string[] }[] = [
    { cmd: 'zenity', args: zenityArgs },
    { cmd: 'kdialog', args: kdialogArgs }
  ]

  let lastError: string | undefined
  let fallbackError: string | undefined
  for (const tool of tools) {
    let toolMissing = false
    for (const candidate of candidates) {
      try {
        const { stdout } = await execRunner(tool.cmd, tool.args, { env: candidate.env })
        const lines = stdout.split(/\r?\n/).filter(Boolean)
        return { cancelled: lines.length === 0, paths: lines }
      } catch (err) {
        const code = (err as { code?: string | number } | null)?.code
        const msg = err instanceof Error ? err.message : String(err)
        if (code === 'ENOENT') {
          fallbackError ??= msg
          toolMissing = true
          break
        }
        if (isDialogDisplayOrUnavailableError(err)) {
          lastError = msg
          continue
        }
        // Exit code 1 without display/system failure means the user cancelled the dialog.
        if (code === 1 || /user canceled|cancelled|-128/i.test(msg)) {
          return { cancelled: true, paths: [] }
        }
        lastError = msg
        break
      }
    }
    if (toolMissing) continue
  }

  return {
    cancelled: true,
    paths: [],
    error: lastError || fallbackError || '未找到可用的图形文件选择对话框（zenity / kdialog）',
    fallbackRequired: true
  }
}

export async function validateLocalPathInput(
  rawPath: string,
  kind: 'dir' | 'file' | 'filesOrFolders',
  requireWritable = false
): Promise<{ ok: boolean; resolvedPath?: string; error?: string }> {
  if (!rawPath || !rawPath.trim()) {
    return { ok: false, error: '路径不能为空' }
  }
  if (/[\0\r\n]/.test(rawPath)) {
    return { ok: false, error: '路径包含非法字符' }
  }
  const expanded = expandLocalPath(rawPath)
  if (!path.isAbsolute(expanded)) {
    return { ok: false, error: '请输入绝对路径或以 ~/ 开头的路径' }
  }
  const resolved = path.resolve(expanded)
  let st
  try {
    st = await lstat(resolved)
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code
    if (code === 'ENOENT') return { ok: false, error: `${kind === 'dir' ? '目录' : '路径'}不存在：${resolved}` }
    if (code === 'EACCES' || code === 'EPERM') return { ok: false, error: `无权访问路径：${resolved}` }
    return { ok: false, error: `无法访问路径：${err instanceof Error ? err.message : String(err)}` }
  }
  if (st.isSymbolicLink()) {
    return { ok: false, error: `不支持符号链接路径：${resolved}` }
  }
  if (kind === 'dir') {
    if (!st.isDirectory()) return { ok: false, error: `路径不是目录：${resolved}` }
    if (requireWritable) {
      try {
        await access(resolved, constants.W_OK | constants.X_OK)
      } catch {
        return { ok: false, error: `目录不可写：${resolved}` }
      }
    }
    return { ok: true, resolvedPath: resolved }
  }
  if (kind === 'file' && !st.isFile()) {
    return { ok: false, error: `路径不是普通文件：${resolved}` }
  }
  if (kind === 'filesOrFolders' && !st.isFile() && !st.isDirectory()) {
    return { ok: false, error: `路径既不是文件也不是目录：${resolved}` }
  }
  return { ok: true, resolvedPath: resolved }
}

/** Splits a command template string into argv tokens respecting quotes. */
export function splitCommandLine(cmd: string): string[] {
  const args: string[] = []
  let current = ''
  let quote: '"' | "'" | null = null
  for (let i = 0; i < cmd.length; i++) {
    const ch = cmd[i]
    if (quote) {
      if (ch === quote) quote = null
      else current += ch
    } else if (ch === '"' || ch === "'") {
      quote = ch
    } else if (/\s/.test(ch)) {
      if (current) {
        args.push(current)
        current = ''
      }
    } else {
      current += ch
    }
  }
  if (quote) throw new Error('自定义编辑器命令中的引号未闭合')
  if (current) args.push(current)
  return args
}

function spawnDetached(command: string, args: string[], env?: NodeJS.ProcessEnv): Promise<void> {
  return new Promise((resolve, reject) => {
    try {
      const child = spawn(command, args, {
        detached: true,
        stdio: 'ignore',
        env: env ?? (process.platform === 'linux' ? resolveLinuxGuiEnv(process.env) : process.env)
      })
      let settled = false
      child.once('error', (err) => {
        if (!settled) {
          settled = true
          reject(err)
        }
      })
      child.once('spawn', () => {
        if (!settled) {
          settled = true
          child.unref()
          resolve()
        }
      })
    } catch (err) {
      reject(err)
    }
  })
}

async function openWithSystemDefault(localPath: string): Promise<string> {
  if (process.platform === 'darwin') {
    await spawnDetached('/usr/bin/open', ['-t', localPath])
    return '系统默认文本编辑器'
  }
  if (process.platform === 'win32') {
    await spawnDetached('notepad.exe', [localPath])
    return '记事本'
  }
  // A remote filename must never select an executable file association.
  for (const editor of ['gnome-text-editor', 'gedit', 'kate', 'mousepad']) {
    try {
      await spawnDetached(editor, [localPath])
      return editor
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err
    }
  }
  throw new Error('没有找到可用的文本编辑器，请在设置中指定编辑器')
}

export function editorArgs(template: string, localPath: string): string[] {
  const [cmd, ...args] = splitCommandLine(template.trim())
  if (!cmd || cmd.includes('{path}') || /^(?:(?:ba|da|z|k|c|tc)?sh|fish|cmd|powershell|pwsh|wscript|cscript)(?:\.exe)?$/i.test(path.basename(cmd))) {
    throw new Error('请直接填写编辑器程序，不能使用命令解释器或将文件作为程序运行')
  }
  if (args.some(arg => arg.includes('{path}') && arg !== '{path}')) throw new Error('{path} 必须是独立参数')
  return [cmd, ...(args.includes('{path}') ? args.map(arg => arg === '{path}' ? localPath : arg) : [...args, localPath])]
}

async function openWithCustomCommand(template: string, localPath: string): Promise<string> {
  const [cmd, ...args] = editorArgs(template, localPath)
  await spawnDetached(cmd, args)
  return '自定义编辑器 (' + cmd + ')'
}

export async function resolveActiveLocalWorkspace(
  orca: OrcaWorkerApi
): Promise<{ workspaceId: string; workspacePath: string } | null> {
  try {
    let focusedId: string | undefined
    try {
      const ctx = await orca.host.call('workspace.readContext')
      focusedId = ctx?.workspaceId
    } catch {
      // ignore
    }
    const listed = await orca.host.call('workspace.list')
    const localWorkspaces = listed.workspaces.filter((w) => !w.hostId || w.hostId === 'local')
    const chosen = localWorkspaces.find(w => w.id === focusedId)
    if (!chosen || !chosen.path) return null
    return { workspaceId: chosen.id, workspacePath: chosen.path }
  } catch {
    return null
  }
}

/** Ensures `.orca-ssh-cache/` is excluded in `.git/info/exclude` without touching tracked `.gitignore`. */
export function ensureGitInfoExclude(workspacePath: string): boolean {
  try {
    const gitPath = path.join(workspacePath, '.git')
    if (!existsSync(gitPath)) return true
    let gitDir = gitPath
    if (lstatSync(gitPath).isFile()) {
      const match = readFileSync(gitPath, 'utf8').trim().match(/^gitdir:\s*(.+)$/i)
      if (!match) return false
      const worktree = path.resolve(workspacePath, match[1].trim())
      const backlink = readFileSync(path.join(worktree, 'gitdir'), 'utf8').trim()
      if (realpathSync(path.resolve(worktree, backlink)) !== realpathSync(gitPath)) return false
      gitDir = path.resolve(worktree, readFileSync(path.join(worktree, 'commondir'), 'utf8').trim())
      if (path.dirname(worktree) !== path.join(gitDir, 'worktrees')) return false
    }
    if (!lstatSync(gitDir).isDirectory() || !lstatSync(path.join(gitDir, 'info')).isDirectory()) return false
    const file = path.join(gitDir, 'info', 'exclude')
    const entry = '.orca-ssh-cache/'
    if (existsSync(file)) {
      const st = lstatSync(file)
      if (!st.isFile() || st.nlink !== 1) return false
      if (readFileSync(file, 'utf8').split(/\r?\n/).some(line => line.trim() === entry)) return true
    }
    appendFileSync(file, '\n' + entry + '\n', { flag: existsSync(file) ? 'a' : 'ax' })
    return true
  } catch {
    return false
  }
}

async function tryOpenInOrcaEditor(orca: OrcaWorkerApi, localPath: string): Promise<{ ok: boolean; error?: string }> {
  try {
    const ws = await resolveActiveLocalWorkspace(orca)
    if (!ws) {
      return { ok: false, error: '当前没有打开的本地 Orca 工作区' }
    }
    const resolvedWs = path.resolve(ws.workspacePath)
    const resolvedFile = path.resolve(localPath)
    const rel = path.relative(resolvedWs, resolvedFile)
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
      return { ok: false, error: '缓存文件位于工作区外部' }
    }
    const posixRel = rel.split(path.sep).join('/')
    await orca.host.call('editor.open', { workspaceId: ws.workspaceId, path: posixRel })
    return { ok: true }
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) }
  }
}

export const defaultLocalDialogAdapter: LocalDialogAdapter = {
  async pickFiles(options = {}) {
    const multiple = options.multiple ?? true
    const title = options.title ?? (multiple ? '选择要上传的文件' : '选择文件')
    try {
      if (process.platform === 'darwin') {
        const defaultLoc = options.defaultDir ? ' default location (POSIX file (item 2 of argv))' : ''
        const multiClause = multiple ? ' with multiple selections allowed' : ''
        const script = [
          'on run argv',
          'set chosen to choose file with prompt (item 1 of argv)' + defaultLoc + multiClause,
          multiple
            ? 'set outList to {}\nrepeat with f in chosen\nset end of outList to POSIX path of f\nend repeat\nset AppleScript\'s text item delimiters to linefeed\nreturn outList as text'
            : 'return POSIX path of chosen',
          'end run'
        ].join('\n')
        const { stdout } = await execFileAsync('/usr/bin/osascript', ['-e', script, '--', title, options.defaultDir || ''])
        const paths = stdout
          .split(/\r?\n/)
          .filter(Boolean)
        return { cancelled: paths.length === 0, paths }
      }

      if (process.platform === 'linux') {
        return runLinuxNativePicker({
          kind: 'files',
          multiple,
          title,
          defaultDir: options.defaultDir
        })
      }

      if (process.platform === 'win32') {
        const ps = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.OpenFileDialog
$dlg.Title = $env:ORCA_PICK_TITLE
$dlg.Multiselect = ${multiple ? '$true' : '$false'}
if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
  $dlg.FileNames -join "\`n"
}
`
        const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-STA', '-Command', ps], { env: { ...process.env, ORCA_PICK_TITLE: title } })
        const paths = stdout
          .split(/\r?\n/)
          .filter(Boolean)
        return { cancelled: paths.length === 0, paths }
      }

      return { cancelled: true, paths: [], error: '当前系统不支持原生文件选择框', fallbackRequired: true }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/user canceled|cancelled|-128/i.test(msg)) {
        return { cancelled: true, paths: [] }
      }
      return { cancelled: true, paths: [], error: msg, fallbackRequired: true }
    }
  },

  async pickFolder(options = {}) {
    const title = options.title ?? '选择文件夹'
    try {
      if (process.platform === 'darwin') {
        const script = 'on run argv\nreturn POSIX path of (choose folder with prompt (item 1 of argv))\nend run'
        const { stdout } = await execFileAsync('/usr/bin/osascript', ['-e', script, '--', title])
        const folder = stdout.replace(/\r?\n$/, '').replace(/(.+)\/$/, '$1')
        return { cancelled: !folder, path: folder || undefined }
      }

      if (process.platform === 'linux') {
        const res = await runLinuxNativePicker({
          kind: 'folder',
          title,
          defaultDir: options.defaultDir
        })
        return {
          cancelled: res.cancelled,
          path: res.paths[0],
          error: res.error,
          fallbackRequired: res.fallbackRequired
        }
      }

      if (process.platform === 'win32') {
        const ps = `
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()
Add-Type -AssemblyName System.Windows.Forms
$dlg = New-Object System.Windows.Forms.FolderBrowserDialog
$dlg.Description = $env:ORCA_PICK_TITLE
if ($dlg.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
  $dlg.SelectedPath
}
`
        const { stdout } = await execFileAsync('powershell.exe', ['-NoProfile', '-STA', '-Command', ps], { env: { ...process.env, ORCA_PICK_TITLE: title } })
        const folder = stdout.replace(/\r?\n$/, '')
        return { cancelled: !folder, path: folder || undefined }
      }

      return { cancelled: true, error: '当前系统不支持原生文件夹选择框', fallbackRequired: true }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      if (/user canceled|cancelled|-128/i.test(msg)) {
        return { cancelled: true }
      }
      return { cancelled: true, error: msg, fallbackRequired: true }
    }
  },

  async openInEditor({ orca, localPath, editorMode, customEditorCommand }) {
    if (editorMode === 'orca') {
      const orcaRes = await tryOpenInOrcaEditor(orca, localPath)
      if (orcaRes.ok) {
        return { editorUsed: 'Orca 内置编辑器' }
      }
      // Graceful fallback to custom or system editor when Orca cannot open an external cache path
      try {
        const used = await openWithSystemDefault(localPath)
        return {
          editorUsed: used,
          warning: `Orca 内置编辑器无法直接打开缓存文件（${orcaRes.error || '未知原因'}），已自动改用${used}打开，保存后仍会自动上传回服务器`
        }
      } catch (fallbackErr) {
        throw new Error(
          `无法打开本地编辑器（Orca: ${orcaRes.error}; 回退失败: ${fallbackErr instanceof Error ? fallbackErr.message : String(fallbackErr)}）`
        )
      }
    }

    if (editorMode === 'vscode') {
      await spawnDetached('code', [localPath])
      return { editorUsed: 'VS Code (code)' }
    }
    if (editorMode === 'cursor') {
      await spawnDetached('cursor', [localPath])
      return { editorUsed: 'Cursor (cursor)' }
    }
    if (editorMode === 'custom') {
      if (!customEditorCommand?.trim()) {
        const used = await openWithSystemDefault(localPath)
        return { editorUsed: used, warning: '未配置自定义编辑器命令，已使用系统默认编辑器打开' }
      }
      const editorUsed = await openWithCustomCommand(customEditorCommand, localPath)
      return { editorUsed }
    }
    const editorUsed = await openWithSystemDefault(localPath)
    return { editorUsed }
  },

  async openWithSystem(localPath, kind = 'any') {
    const res = await openPathWithSystemApp(localPath, kind)
    return { command: res.command, resolvedPath: res.resolvedPath }
  }
}
