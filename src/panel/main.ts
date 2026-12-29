import {
  escapeHtml,
  formatBytes,
  formatDateTime,
  isSystemOpenMediaFile,
  joinRemotePath,
  parentRemotePath
} from '../shared/format.ts'
import type { SftpEntry, SshServerProfile, SshSessionInfo } from '../shared/types.ts'
import {
  openAuthPromptModal,
  openChmodModal,
  openConfirmModal,
  openEditErrorModal,
  openGroupModal,
  openHostKeyModal,
  openLocalPathFallbackModal,
  openMoveGroupModal,
  openPortForwardsModal,
  openPromptModal,
  openServerModal,
  openSettingsModal,
  openSshConfigImportModal,
  saveEditCopyWithFallback,
  type ModalActions
} from './modals.ts'
import { onWorkerEvent, parentLocalDir, rpc, reportError, showToast } from './rpc.ts'
import { applyBootstrap, createInitialState, type PanelState } from './state.ts'
import { buildGroupTree, quickConnectGroups } from './group-tree.ts'
import { TerminalManager } from './terminal.ts'

const state: PanelState = createInitialState()
const terminals = new TerminalManager()

let shellMounted = false

const modalActions: ModalActions = {
  refreshUI: () => renderDynamicAreas(),
  onServersChanged: (servers) => {
    state.servers = servers
    renderDynamicAreas()
  },
  onGroupsChanged: (groups) => {
    state.groups = groups
    renderDynamicAreas()
  },
  onSettingsChanged: (settings) => {
    state.settings = settings
    state.sftpShowHidden = settings.showHiddenFiles
    renderDynamicAreas()
  },
  onRetryEditUpload: (editId) => handleRetryEditUpload(editId)
}

function authBadgeLabel(authType: SshServerProfile['authType']): string {
  switch (authType) {
    case 'password':
      return '密码'
    case 'privateKey':
      return '私钥'
    case 'agent':
      return 'Agent'
    case 'keyboardInteractive':
      return 'MFA/2FA'
  }
}

function renderServerLabel(server: SshServerProfile): string {
  const name = escapeHtml(server.name)
  const host = server.host.includes(':') && !server.host.startsWith('[') ? `[${server.host}]` : server.host
  const address = escapeHtml(`${server.username}@${host}`)
  const port = escapeHtml(String(server.port))
  return `<span class="server-label" title="${name}  ${address}:${port}">
    <span class="server-name">${name}</span>
    <span class="server-address">${address}${server.port === 22 ? '' : ':' + port}</span>
  </span>`
}

function editStatusLabel(status: string): { text: string; cls: string } {
  switch (status) {
    case 'watching':
      return { text: '监听中', cls: '' }
    case 'uploading':
      return { text: '上传中…', cls: 'warning' }
    case 'synced':
      return { text: '已自动同步', cls: 'success' }
    case 'permission_denied':
      return { text: '权限不足', cls: 'danger' }
    case 'error':
      return { text: '上传失败', cls: 'danger' }
    default:
      return { text: status, cls: '' }
  }
}

function transferStatusLabel(status: string): { text: string; cls: string } {
  switch (status) {
    case 'running':
      return { text: '传输中', cls: 'warning' }
    case 'completed':
      return { text: '已完成', cls: 'success' }
    case 'partial_error':
      return { text: '部分失败', cls: 'danger' }
    case 'failed':
      return { text: '失败', cls: 'danger' }
    case 'cancelled':
      return { text: '已取消', cls: '' }
    default:
      return { text: '排队中', cls: '' }
  }
}

function fileIcon(entry: SftpEntry): string {
  if (entry.type === 'directory' || entry.linkTargetType === 'directory') return '📁'
  if (entry.type === 'symlink') return '🔗'
  const lower = entry.name.toLowerCase()
  if (/\.(json|yml|yaml|toml|ini|conf|cfg|env)$/.test(lower)) return '⚙'
  if (/\.(sh|bash|zsh|py|ts|js|go|rs|java|c|cpp|rb|php|sql)$/.test(lower)) return '📜'
  if (/\.(gz|tar|zip|tgz|bz2|xz|7z)$/.test(lower)) return '📦'
  if (/\.(log|txt|md)$/.test(lower)) return '📝'
  return '📄'
}

// ---- Actions ----

const connectingServers = new Set<string>()

async function connectToServer(serverId: string): Promise<void> {
  const srv = state.servers.find((s) => s.id === serverId)
  if (!srv || connectingServers.has(serverId)) return
  const notice = document.createElement('div')
  notice.className = 'toast info'
  notice.innerHTML = `
    <span class="boot-spinner" aria-hidden="true"></span>
    <strong>正在连接</strong>
    ${renderServerLabel(srv)}`
  document.getElementById('connection-root')!.appendChild(notice)
  connectingServers.add(serverId)
  try {
    const dims = terminals.getDimensions()
    const res = await rpc('session.connect', { serverId, cols: dims.cols, rows: dims.rows }, 120_000)
    upsertSession(res.session)
    state.activeSessionId = res.session.sessionId
    state.sftpSessionId = res.session.sessionId
    state.sftpCwd = res.session.cwd || '/'
    renderDynamicAreas()
    await terminals.setActive(res.session.sessionId)
    void loadSftpDirectory(res.session.sessionId, state.sftpCwd)
    notice.className = 'toast success'
    notice.innerHTML = `<strong>已连接到</strong>${renderServerLabel(srv)}`
  } catch (err) {
    notice.className = 'toast error'
    notice.textContent = `连接 ${srv.name} 失败：${err instanceof Error ? err.message : String(err)}`
  } finally {
    connectingServers.delete(serverId)
    setTimeout(() => notice.remove(), notice.classList.contains('error') ? 5000 : 1200)
  }
}

function upsertSession(session: SshSessionInfo): void {
  const idx = state.sessions.findIndex((s) => s.sessionId === session.sessionId)
  if (idx >= 0) state.sessions[idx] = session
  else state.sessions.push(session)
}

async function disconnectSession(sessionId: string): Promise<void> {
  try {
    await rpc('session.disconnect', { sessionId })
  } catch (err) {
    reportError(err)
    return
  }
  state.sessions = state.sessions.filter((s) => s.sessionId !== sessionId)
  terminals.disposeSession(sessionId)
  if (state.activeSessionId === sessionId) {
    state.activeSessionId = state.sessions[0]?.sessionId ?? null
    await terminals.setActive(state.activeSessionId)
  }
  if (state.sftpSessionId === sessionId) {
    state.sftpSessionId = state.activeSessionId
    if (state.sftpSessionId) {
      const next = state.sessions.find((s) => s.sessionId === state.sftpSessionId)
      void loadSftpDirectory(state.sftpSessionId, next?.cwd || '/')
    } else {
      state.sftpEntries = []
      state.sftpCwd = '/'
    }
  }
  renderDynamicAreas()
}

async function reconnectSession(sessionId: string): Promise<void> {
  showToast('正在重新连接 SSH 会话…', 'info', 2200)
  try {
    const dims = terminals.getDimensions()
    const res = await rpc('session.reconnect', { sessionId, cols: dims.cols, rows: dims.rows }, 120_000)
    upsertSession(res.session)
    renderDynamicAreas()
    if (state.activeSessionId === sessionId) await terminals.setActive(sessionId)
    if (state.sftpSessionId === sessionId) {
      void loadSftpDirectory(sessionId, res.session.cwd || '/')
    }
    showToast(`已重新连接 ${res.session.serverName}`, 'success')
  } catch (err) {
    showToast(`重连失败：${err instanceof Error ? err.message : String(err)}`, 'error', 5000)
  }
}

let directoryRequest = 0

async function loadSftpDirectory(sessionId: string, dirPath?: string): Promise<void> {
  const request = ++directoryRequest
  state.sftpSessionId = sessionId
  state.sftpCwd = dirPath || '/'
  state.sftpEntries = []
  state.sftpLoading = true
  state.sftpError = null
  renderLeftPane()
  try {
    const res = await rpc('sftp.list', {
      sessionId,
      path: dirPath,
      showHidden: state.sftpShowHidden
    })
    if (request !== directoryRequest || state.sftpSessionId !== sessionId) return
    const session = state.sessions.find(s => s.sessionId === sessionId)
    if (session) session.cwd = res.cwd
    state.sftpCwd = res.cwd
    state.sftpEntries = res.entries
    state.sftpSelectedPath = null
  } catch (err) {
    if (request !== directoryRequest || state.sftpSessionId !== sessionId) return
    state.sftpError = err instanceof Error ? err.message : String(err)
  } finally {
    if (request === directoryRequest) {
      state.sftpLoading = false
      renderLeftPane()
    }
  }
}

async function handleDoubleClickEntry(entry: SftpEntry): Promise<void> {
  if (!state.sftpSessionId) return
  if (entry.type === 'directory' || entry.linkTargetType === 'directory') {
    await loadSftpDirectory(state.sftpSessionId, entry.path)
    return
  }
  if (isSystemOpenMediaFile(entry.name)) {
    await handleOpenRemoteMedia(entry)
    return
  }
  await handleOpenRemoteForEdit(entry.path, false)
}

async function handleOpenRemoteMedia(entry: SftpEntry, sessionId = state.sftpSessionId): Promise<void> {
  if (!sessionId) return
  showToast(`正在准备打开 ${entry.name}…`, 'info', 2200)
  try {
    const res = await rpc('media.openRemote', { sessionId, remotePath: entry.path }, 180_000)
    if (res.navigatedDir) {
      if (state.sftpSessionId === sessionId) await loadSftpDirectory(sessionId, res.navigatedDir)
      return
    }
    showToast(
      res.reusedCache
        ? `已使用本地缓存打开 ${res.fileName || entry.name}（未开启回传监听）`
        : `已下载并用系统默认程序打开 ${res.fileName || entry.name}（未开启回传监听）`,
      'success',
      4200
    )
  } catch (err) {
    showToast(`打开媒体文件失败：${err instanceof Error ? err.message : String(err)}`, 'error', 5000)
  }
}

async function handleOpenRemoteForEdit(remotePath: string, force: boolean, sessionId = state.sftpSessionId): Promise<void> {
  if (!sessionId) return
  try {
    const res = await rpc('edit.openRemote', {
      sessionId,
      remotePath,
      force
    })
    if (res.navigatedDir) {
      if (state.sftpSessionId === sessionId) await loadSftpDirectory(sessionId, res.navigatedDir)
      return
    }
    if (res.requiresConfirm) {
      const ok = await openConfirmModal({
        title: '大文件编辑确认',
        message: `远程文件 ${remotePath} 大小为 ${formatBytes(res.fileSize || 0)}，超过阈值 (${res.thresholdMB || 10} MB)。确认下载到本地并在编辑器中打开吗？`,
        confirmText: '仍要下载并打开'
      })
      if (ok) {
        await handleOpenRemoteForEdit(remotePath, true, sessionId)
      }
      return
    }
    if (res.editSession) {
      upsertEditSession(res.editSession)
      state.subPaneTab = 'edits'
      renderDynamicAreas()
      if (res.warning) {
        showToast(res.warning, 'warning', 5200)
      } else {
        showToast(
          `已通过 ${res.editSession.editorUsed} 打开 ${res.editSession.fileName}，保存后将自动上传回服务器`,
          'success',
          4200
        )
      }
    }
  } catch (err) {
    showToast(`打开远程文件失败：${err instanceof Error ? err.message : String(err)}`, 'error', 5000)
  }
}

function upsertEditSession(edit: PanelState['editSessions'][number]): void {
  const idx = state.editSessions.findIndex((e) => e.editId === edit.editId)
  if (idx >= 0) state.editSessions[idx] = edit
  else state.editSessions.unshift(edit)

  if (edit.status === 'synced' || edit.status === 'watching' || edit.status === 'closed') {
    state.uploadAlerts = state.uploadAlerts.filter((a) => a.editId !== edit.editId)
  }
}

async function handleRetryEditUpload(editId: string): Promise<void> {
  try {
    const res = await rpc('edit.retryUpload', { editId })
    upsertEditSession(res.editSession)
    renderDynamicAreas()
    if (res.editSession.status === 'synced') {
      showToast(`重新上传成功：${res.editSession.remotePath}`, 'success')
    }
  } catch (err) {
    showToast(err instanceof Error ? err.message : String(err), 'error')
  }
}

async function handleUploadFilesPicker(): Promise<void> {
  const { sftpSessionId: sessionId, sftpCwd: remoteDir } = state
  if (!sessionId) return
  try {
    const picked = await rpc('local.pickFiles', {
      multiple: true,
      title: '选择要上传到远程服务器的文件',
      defaultDir: state.lastLocalUploadDir || undefined
    })
    let localPaths = picked.paths
    if (picked.error || picked.fallbackRequired) {
      const fallback = await openLocalPathFallbackModal({
        title: '输入要上传的本地文件路径',
        mode: 'files',
        defaultValue: state.lastLocalUploadDir || '',
        reason: picked.error,
        confirmText: '开始上传',
        allowBrowserPicker: true
      })
      if (!fallback) return
      if (fallback.useBrowserPicker) {
        document.getElementById('hidden-file-input')?.click()
        return
      }
      localPaths = fallback.paths
    } else if (picked.cancelled || localPaths.length === 0) {
      return
    }
    if (localPaths[0]) state.lastLocalUploadDir = parentLocalDir(localPaths[0])
    state.subPaneTab = 'transfers'
    showToast(`开始上传 ${localPaths.length} 个文件…`, 'info')
    const { tasks } = await rpc('sftp.uploadLocalPaths', {
      sessionId,
      remoteDir,
      localPaths
    }, 120_000)
    const failed = tasks.filter(t => t.status === 'failed' || t.status === 'partial_error')
    if (failed.length) showToast(failed.length + ' 项上传异常，' + failed[0].error, 'error')
    if (state.sftpSessionId === sessionId && state.sftpCwd === remoteDir) await loadSftpDirectory(sessionId, remoteDir)
  } catch (err) {
    showToast(`上传失败：${err instanceof Error ? err.message : String(err)}`, 'error')
  }
}

async function handleUploadFolderPicker(): Promise<void> {
  const { sftpSessionId: sessionId, sftpCwd: remoteDir } = state
  if (!sessionId) return
  try {
    const picked = await rpc('local.pickFolder', {
      title: '选择要递归上传的本地文件夹',
      defaultDir: state.lastLocalUploadDir || undefined
    })
    let folderPath = picked.path
    if (picked.error || picked.fallbackRequired) {
      const fallback = await openLocalPathFallbackModal({
        title: '输入要上传的本地文件夹路径',
        mode: 'folder',
        defaultValue: state.lastLocalUploadDir || '',
        reason: picked.error,
        confirmText: '开始上传',
        allowBrowserPicker: true
      })
      if (!fallback) return
      if (fallback.useBrowserPicker) {
        document.getElementById('hidden-folder-input')?.click()
        return
      }
      folderPath = fallback.paths[0]
    } else if (picked.cancelled || !folderPath) {
      return
    }
    state.lastLocalUploadDir = folderPath
    state.subPaneTab = 'transfers'
    showToast('正在递归上传文件夹…', 'info')
    const { tasks } = await rpc('sftp.uploadLocalPaths', {
      sessionId,
      remoteDir,
      localPaths: [folderPath]
    }, 120_000)
    const failed = tasks.filter(t => t.status === 'failed' || t.status === 'partial_error')
    if (failed.length) showToast(failed.length + ' 项上传异常，' + failed[0].error, 'error')
    if (state.sftpSessionId === sessionId && state.sftpCwd === remoteDir) await loadSftpDirectory(sessionId, remoteDir)
  } catch (err) {
    showToast(`文件夹上传失败：${err instanceof Error ? err.message : String(err)}`, 'error')
  }
}

async function handleDownloadEntry(entry: SftpEntry, pickFolder = true): Promise<void> {
  const sessionId = state.sftpSessionId
  if (!sessionId) return
  const isDirectory = entry.type === 'directory' || entry.linkTargetType === 'directory'
  try {
    state.subPaneTab = 'transfers'
    let res = await rpc(
      'sftp.downloadToLocal',
      {
        sessionId,
        remotePath: entry.path,
        isDirectory,
        pickFolder
      },
      120_000
    )
    if (res.needsManualPath) {
      const fallback = await openLocalPathFallbackModal({
        title: isDirectory ? '选择远程文件夹的本地保存目录' : '选择远程文件的本地保存目录',
        mode: 'dir',
        defaultValue: state.lastLocalDownloadDir || res.defaultDir || '~/Downloads',
        reason: res.error,
        confirmText: '开始下载'
      })
      const chosenDir = fallback?.paths[0]
      if (!chosenDir) return
      res = await rpc(
        'sftp.downloadToLocal',
        {
          sessionId,
          remotePath: entry.path,
          isDirectory,
          localDestDir: chosenDir,
          pickFolder: false,
          requireExistingWritableDir: true
        },
        120_000
      )
      if (res.task?.status === 'completed') state.lastLocalDownloadDir = chosenDir
    } else if (res.task?.status === 'completed' && res.task.localPath) {
      state.lastLocalDownloadDir = parentLocalDir(res.task.localPath)
    }
    if (res.cancelled) return
    if (res.task?.status === 'completed') {
      showToast(`已下载到 ${res.task.localPath}`, 'success', 4200)
    } else if (res.task?.error) {
      showToast(res.task.error, 'error', 5000)
    }
  } catch (err) {
    showToast(`下载失败：${err instanceof Error ? err.message : String(err)}`, 'error')
  }
}

async function uploadBrowserFiles(fileList: FileList | File[]): Promise<void> {
  const { sftpSessionId: sessionId, sftpCwd: remoteDir } = state
  if (!sessionId) return
  const files = [...fileList]
  if (files.length === 0) return

  const payload: { relativePath: string; contentBase64: string }[] = []
  for (const file of files) {
    const buf = await file.arrayBuffer()
    const bytes = new Uint8Array(buf)
    let bin = ''
    for (let i = 0; i < bytes.length; i += 0x8000) {
      bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    }
    const rel = (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name
    payload.push({ relativePath: rel, contentBase64: btoa(bin) })
  }

  state.subPaneTab = 'transfers'
  try {
    const res = await rpc('sftp.uploadInlineFiles', {
      sessionId,
      remoteDir,
      files: payload
    }, 120_000)
    if (res.task.status === 'completed') {
      showToast(`上传完成（${res.task.completedFiles} 个文件）`, 'success')
    } else if (res.task.error) {
      showToast(res.task.error, 'error', 5000)
    }
    if (state.sftpSessionId === sessionId && state.sftpCwd === remoteDir) await loadSftpDirectory(sessionId, remoteDir)
  } catch (err) {
    showToast(`上传失败：${err instanceof Error ? err.message : String(err)}`, 'error')
  }
}

// ---- Rendering ----

function mountShell(): void {
  if (shellMounted) return
  shellMounted = true
  const app = document.getElementById('app')!
  app.innerHTML = `
    <div class="topbar" id="topbar"></div>
    <div class="workspace-split">
      <aside class="left-pane" id="left-pane" style="width:${state.leftWidth}px"></aside>
      <div class="split-resizer" id="split-resizer"></div>
      <main class="right-pane">
        <div class="session-tabbar" id="session-tabbar"></div>
        <div id="alert-stack-host"></div>
        <div class="terminal-stage" id="terminal-stage">
          <div class="welcome-view" id="welcome-view"></div>
        </div>
      </main>
    </div>
  `

  // Bind split resizer
  const resizer = document.getElementById('split-resizer')!
  const leftPane = document.getElementById('left-pane')!
  resizer.addEventListener('mousedown', (e) => {
    e.preventDefault()
    resizer.classList.add('dragging')
    const startX = e.clientX
    const startWidth = leftPane.getBoundingClientRect().width
    const onMove = (me: MouseEvent) => {
      const next = Math.max(210, Math.min(520, startWidth + (me.clientX - startX)))
      state.leftWidth = next
      leftPane.style.width = `${next}px`
    }
    const onUp = () => {
      resizer.classList.remove('dragging')
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      terminals.fitActive()
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  })

  // Bind fallback file inputs
  const fileInput = document.getElementById('hidden-file-input') as HTMLInputElement
  fileInput.addEventListener('change', () => {
    if (fileInput.files?.length) {
      void uploadBrowserFiles(fileInput.files).catch(reportError)
      fileInput.value = ''
    }
  })
  const folderInput = document.getElementById('hidden-folder-input') as HTMLInputElement
  folderInput.addEventListener('change', () => {
    if (folderInput.files?.length) {
      void uploadBrowserFiles(folderInput.files).catch(reportError)
      folderInput.value = ''
    }
  })

  terminals.mountStage(document.getElementById('terminal-stage')!, state.theme)
}

function renderDynamicAreas(): void {
  if (!shellMounted) mountShell()
  renderTopbar()
  renderLeftPane()
  renderSessionTabbar()
  renderAlertStack()
  renderWelcomeView()
}

function renderTopbar(): void {
  const el = document.getElementById('topbar')
  if (!el) return
  const activeCount = state.sessions.filter((s) => s.status === 'connected').length
  const failedEdits = state.editSessions.filter((e) => e.status === 'error' || e.status === 'permission_denied').length
  const runningTransfers = state.transfers.filter((t) => t.status === 'running').length

  el.innerHTML = `
    <div class="topbar-left">
      <button class="btn btn-ghost btn-icon" data-act="toggle-left" title="折叠/展开左侧边栏">☰</button>
      <span class="brand">
        <span class="brand-dot ${activeCount > 0 ? 'online' : ''}"></span>
        SSH 管理
      </span>
      ${activeCount > 0 ? `<span class="badge success">${activeCount} 在线</span>` : ''}
    </div>
    <div class="topbar-right">
      <button class="btn btn-primary" data-act="new-server">+ 主机</button>
      <button class="btn" data-act="import-config" title="导入 ~/.ssh/config">导入配置</button>
      <button class="btn" data-act="port-forwards" title="管理当前会话的端口转发">端口转发</button>
      <button class="btn" data-act="focus-edits" title="查看活动编辑监听">
        编辑同步${state.editSessions.length > 0 ? ` <span class="badge ${failedEdits > 0 ? 'danger' : ''}">${state.editSessions.length}</span>` : ''}
      </button>
      <button class="btn" data-act="focus-transfers" title="查看文件传输队列">
        传输${runningTransfers > 0 ? ` <span class="badge warning">${runningTransfers}</span>` : state.transfers.length > 0 ? ` <span class="badge">${state.transfers.length}</span>` : ''}
      </button>
      <button class="btn btn-ghost btn-icon" data-act="settings" title="插件设置与已知主机">⚙</button>
    </div>
  `

  el.querySelector('[data-act="toggle-left"]')?.addEventListener('click', () => {
    state.leftCollapsed = !state.leftCollapsed
    document.getElementById('left-pane')?.classList.toggle('collapsed', state.leftCollapsed)
    document.getElementById('split-resizer')!.style.display = state.leftCollapsed ? 'none' : ''
    window.setTimeout(() => terminals.fitActive(), 40)
  })
  el.querySelector('[data-act="new-server"]')?.addEventListener('click', () => openServerModal(state, modalActions))
  el.querySelector('[data-act="import-config"]')?.addEventListener('click', () => void openSshConfigImportModal(state, modalActions))
  el.querySelector('[data-act="port-forwards"]')?.addEventListener('click', () => openPortForwardsModal(state, modalActions))
  el.querySelector('[data-act="focus-edits"]')?.addEventListener('click', () => {
    state.leftCollapsed = false
    document.getElementById('split-resizer')!.style.display = ''
    document.getElementById('left-pane')?.classList.remove('collapsed')
    state.leftTab = 'sftp'
    state.subPaneTab = 'edits'
    renderLeftPane()
  })
  el.querySelector('[data-act="focus-transfers"]')?.addEventListener('click', () => {
    state.leftCollapsed = false
    document.getElementById('split-resizer')!.style.display = ''
    document.getElementById('left-pane')?.classList.remove('collapsed')
    state.leftTab = 'sftp'
    state.subPaneTab = 'transfers'
    renderLeftPane()
  })
  el.querySelector('[data-act="settings"]')?.addEventListener('click', () => openSettingsModal(state, modalActions))
}

function renderLeftPane(): void {
  const el = document.getElementById('left-pane')
  if (!el) return
  el.classList.toggle('collapsed', state.leftCollapsed)

  const editBadge = state.editSessions.length
  const activeFailed = state.editSessions.some((e) => e.status === 'permission_denied' || e.status === 'error')

  el.innerHTML = `
    <div class="left-tabs">
      <button class="left-tab ${state.leftTab === 'servers' ? 'active' : ''}" data-left-tab="servers">
        主机分组 <span class="badge">${state.servers.length}</span>
      </button>
      <button class="left-tab ${state.leftTab === 'sftp' ? 'active' : ''}" data-left-tab="sftp">
        文件管理${editBadge > 0 ? ` <span class="badge ${activeFailed ? 'danger' : 'success'}">${editBadge}</span>` : ''}
      </button>
    </div>
    <div id="left-content" style="flex:1;min-height:0;display:flex;flex-direction:column;overflow:hidden"></div>
  `

  el.querySelectorAll<HTMLButtonElement>('[data-left-tab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.leftTab = btn.dataset.leftTab as 'servers' | 'sftp'
      if (state.leftTab === 'sftp' && state.activeSessionId && state.sftpSessionId !== state.activeSessionId) {
        const sess = state.sessions.find((s) => s.sessionId === state.activeSessionId)
        if (sess?.status === 'connected') {
          void loadSftpDirectory(sess.sessionId, sess.cwd || '/')
          return
        }
      }
      renderLeftPane()
    })
  })

  if (state.leftTab === 'servers') {
    renderServersTab(el.querySelector('#left-content')!)
  } else {
    renderSftpTab(el.querySelector('#left-content')!)
  }
}

function renderServerRowHtml(server: SshServerProfile): string {
  const activeSess = state.sessions.find((s) => s.serverId === server.id && s.status === 'connected')
  const jumpHost = server.jumpHostId ? state.servers.find((s) => s.id === server.jumpHostId) : undefined
  return `
    <div class="server-row ${activeSess ? 'connected' : ''}" data-server-id="${escapeHtml(server.id)}">
      <svg class="server-icon" viewBox="0 0 20 20" role="img">
        <title>服务器 · ${activeSess ? '已连接' : '未连接'}</title>
        <rect x="2" y="2" width="16" height="6.5" rx="1.5"/>
        <rect x="2" y="11.5" width="16" height="6.5" rx="1.5"/>
        <path d="M5.5 5.25h.5m4 0h4.5M5.5 14.75h.5m4 0h4.5"/>
      </svg>
      <div class="server-main">
        <div class="server-title-line">
          ${server.favorite ? '<span style="color:var(--warning);font-size:11px">★</span>' : ''}
          ${renderServerLabel(server)}
        </div>
        <div class="server-badges">
          <span class="mini-chip">${authBadgeLabel(server.authType)}</span>
          ${jumpHost ? `<span class="mini-chip">跳板:${escapeHtml(jumpHost.name)}</span>` : ''}
          ${server.tags.slice(0, 3).map((t) => `<span class="mini-chip">#${escapeHtml(t)}</span>`).join('')}
        </div>
      </div>
      <div class="server-actions">
        <button class="btn btn-xs btn-primary" data-srv-connect="${escapeHtml(server.id)}" title="连接">连</button>
        <button class="btn btn-xs" data-srv-test="${escapeHtml(server.id)}" title="测试连通性">测</button>
        <button class="btn btn-xs" data-srv-edit="${escapeHtml(server.id)}" title="编辑">编</button>
        <button class="btn btn-xs" data-srv-move="${escapeHtml(server.id)}" title="移动分组">移</button>
        <button class="btn btn-xs" data-srv-orca-term="${escapeHtml(server.id)}" title="在 Orca 原生终端打开">终</button>
        <button class="btn btn-xs btn-ghost" data-srv-del="${escapeHtml(server.id)}" title="删除">✕</button>
      </div>
    </div>
  `
}

let changingCollapse = false
const foldedMatches = new Set<string>()

function renderServersTab(container: HTMLElement): void {
  const q = state.searchQuery.trim().toLowerCase()
  const tag = state.selectedTag
  const allTags = Array.from(new Set(state.servers.flatMap((s) => s.tags))).sort()

  const filteredServers = state.servers.filter((s) => {
    if (tag && !s.tags.includes(tag)) return false
    if (!q) return true
    return (
      s.name.toLowerCase().includes(q) ||
      s.host.toLowerCase().includes(q) ||
      s.username.toLowerCase().includes(q) ||
      s.tags.some((t) => t.toLowerCase().includes(q))
    )
  })

  const favorites = filteredServers.filter((s) => s.favorite)
  const filtering = Boolean(q || tag)
  const { roots, ungrouped } = buildGroupTree(state.groups, filteredServers, filtering)
  const allExpanded = state.groups.every(g => !g.collapsed) && (!filtering || !foldedMatches.size)
  const allCollapsed = state.groups.every(g => g.collapsed) && (!filtering || roots.every(n => foldedMatches.has(n.group.id)))

  function renderGroup({ group, children, servers, count }: typeof roots[number]): string {
    const collapsed = filtering ? foldedMatches.has(group.id) : Boolean(group.collapsed)
    const id = escapeHtml(group.id)
    const name = escapeHtml(group.name)
    const color = /^#[0-9a-f]{6}$/i.test(group.color || '') ? group.color : '#3b82f6'
    return `
      <li class="group-branch">
        <div class="group-row">
          <button type="button" class="group-toggle" data-group-toggle="${id}" aria-expanded="${!collapsed}" title="${name}">
            <svg class="group-caret" viewBox="0 0 12 12" aria-hidden="true"><path d="m4 2 4 4-4 4"/></svg>
            <svg class="group-folder" viewBox="0 0 20 18" aria-hidden="true" style="color:${color}">
              <path d="M2 4a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z"/>
              <path d="M2 7h16"/>
            </svg>
            <span class="group-name">${name}</span>
            <span class="badge">${count}</span>
          </button>
          <span class="group-actions">
            <button class="btn btn-xs btn-ghost" data-grp-add-srv="${id}" title="在此分组新建主机">+</button>
            <button class="btn btn-xs btn-ghost" data-grp-add-sub="${id}" title="新建子分组">
              <svg width="15" height="15" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true">
                <path d="M2 5a2 2 0 0 1 2-2h4l2 2h6a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2Z M7 11h6 M10 8v6"/>
              </svg>
            </button>
            <button class="btn btn-xs btn-ghost" data-grp-edit="${id}" title="重命名/编辑分组">✎</button>
            <button class="btn btn-xs btn-ghost" data-grp-del="${id}" title="删除分组">✕</button>
          </span>
        </div>
        ${collapsed || (!children.length && !servers.length) ? '' : `
          <ul class="group-children">
            ${children.map(renderGroup).join('')}
            ${servers.map(server => `<li>${renderServerRowHtml(server)}</li>`).join('')}
          </ul>`}
      </li>
    `
  }

  container.innerHTML = `
    <div class="pane-toolbar">
      <input class="input" style="flex:1" data-server-search value="${escapeHtml(state.searchQuery)}" placeholder="搜索主机、IP、用户名、标签…" />
      <button class="btn" data-new-group title="新建分组">+ 分组</button>
    </div>
    ${
      allTags.length > 0
        ? `<div class="tag-bar">
            <button class="tag-pill ${!state.selectedTag ? 'active' : ''}" data-tag="">全部</button>
            ${allTags
              .map(
                (t) =>
                  `<button class="tag-pill ${state.selectedTag === t ? 'active' : ''}" data-tag="${escapeHtml(t)}">#${escapeHtml(t)}</button>`
              )
              .join('')}
          </div>`
        : ''
    }
    <div class="scroll-area server-list">
      ${
        state.servers.length === 0 && state.groups.length === 0
          ? `<div class="empty-state">
              <div>还没有配置 SSH 服务器</div>
              <div style="display:flex;gap:6px">
                <button class="btn btn-primary" data-empty-add>+ 新建主机</button>
                <button class="btn" data-empty-import>导入 ~/.ssh/config</button>
              </div>
            </div>`
          : `
            ${
              favorites.length > 0
                ? `<div class="section-header"><span>★ 常用收藏</span><span>${favorites.length}</span></div>
                   ${favorites.map(renderServerRowHtml).join('')}`
                : ''
            }
            ${roots.length ? `<div class="section-header">
                <span>服务器分组</span>
                <span class="group-bulk-actions">
                  <button class="btn btn-xs btn-ghost" data-collapse-all="false" title="展开所有分组和子分组" ${allExpanded ? 'disabled' : ''}>全部展开</button>
                  <button class="btn btn-xs btn-ghost" data-collapse-all="true" title="收起所有分组和子分组" ${allCollapsed ? 'disabled' : ''}>全部收起</button>
                </span>
              </div>
              <ul class="group-tree" aria-label="服务器分组">${roots.map(renderGroup).join('')}</ul>` : ''}
            ${filtering && !filteredServers.length ? '<div class="empty-state">没有匹配的主机</div>' : ''}
            ${
              ungrouped.length > 0
                ? `<div class="section-header"><span>未分组</span><span>${ungrouped.length}</span></div>
                   ${ungrouped.map(renderServerRowHtml).join('')}`
                : ''
            }
          `
      }
    </div>
  `

  const searchInput = container.querySelector<HTMLInputElement>('[data-server-search]')
  searchInput?.addEventListener('input', () => {
    state.searchQuery = searchInput.value
    foldedMatches.clear()
    const pos = searchInput.selectionStart
    renderServersTab(container)
    const nextInput = container.querySelector<HTMLInputElement>('[data-server-search]')
    if (nextInput) {
      nextInput.focus()
      if (pos !== null) nextInput.setSelectionRange(pos, pos)
    }
  })

  container.querySelector('[data-new-group]')?.addEventListener('click', () => openGroupModal(state, modalActions))
  container.querySelector('[data-empty-add]')?.addEventListener('click', () => openServerModal(state, modalActions))
  container.querySelector('[data-empty-import]')?.addEventListener('click', () => void openSshConfigImportModal(state, modalActions))

  container.querySelectorAll<HTMLButtonElement>('[data-tag]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.selectedTag = btn.dataset.tag || null
      foldedMatches.clear()
      renderServersTab(container)
    })
  })

  // Group events
  const toggles = container.querySelectorAll<HTMLButtonElement>('[data-group-toggle], [data-collapse-all]')
  toggles.forEach(button => {
    if (changingCollapse) button.disabled = true
    button.addEventListener('click', async () => {
      if (changingCollapse || !button.isConnected) return
      const id = button.dataset.groupToggle
      const collapsed = button.dataset.collapseAll === 'true'
      if (filtering && id) {
        if (!foldedMatches.delete(id)) foldedMatches.add(id)
      } else {
        changingCollapse = true
        toggles.forEach(toggle => { toggle.disabled = true })
        try {
          const res = id
            ? await rpc('group.toggleCollapse', { id, collapsed: button.getAttribute('aria-expanded') === 'true' })
            : await rpc('group.setAllCollapsed', { collapsed })
          state.groups = res.groups
          // A bulk action applies to the entire tree, including groups hidden by a filter.
          if (!id && filtering && tag === state.selectedTag && q === state.searchQuery.trim().toLowerCase()) {
            foldedMatches.clear()
            if (collapsed) for (const group of res.groups) foldedMatches.add(group.id)
          }
        } catch (err) {
          reportError(err)
        } finally {
          changingCollapse = false
        }
      }
      const list = document.querySelector('.server-list')
      const current = list?.parentElement
      if (!current) return
      const search = current.querySelector<HTMLInputElement>('[data-server-search]')
      const editingSearch = search && search === document.activeElement
      const { scrollLeft, scrollTop } = list
      renderServersTab(current)
      current.querySelector('.server-list')!.scrollTo(scrollLeft, scrollTop)
      if (editingSearch) {
        const input = current.querySelector<HTMLInputElement>('[data-server-search]')!
        input.focus()
        input.setSelectionRange(search.selectionStart, search.selectionEnd)
      } else if (id && !document.querySelector('.modal-backdrop')) {
        current.querySelector<HTMLButtonElement>(`[data-group-toggle="${CSS.escape(id)}"]`)?.focus({ preventScroll: true })
      }
    })
  })
  container.querySelectorAll<HTMLButtonElement>('[data-grp-add-srv]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      openServerModal(state, modalActions, undefined, btn.dataset.grpAddSrv!)
    })
  })
  container.querySelectorAll<HTMLButtonElement>('[data-grp-add-sub]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      openGroupModal(state, modalActions, undefined, btn.dataset.grpAddSub!)
    })
  })
  container.querySelectorAll<HTMLButtonElement>('[data-grp-edit]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      const grp = state.groups.find((g) => g.id === btn.dataset.grpEdit)
      if (grp) openGroupModal(state, modalActions, grp)
    })
  })
  container.querySelectorAll<HTMLButtonElement>('[data-grp-del]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation()
      const grp = state.groups.find((g) => g.id === btn.dataset.grpDel)
      if (!grp) return
      const ok = await openConfirmModal({
        title: '删除分组',
        message: `确定删除分组「${grp.name}」吗？组内的服务器不会被删除，将自动移至上级分组或未分组。`,
        confirmText: '删除分组',
        danger: true
      })
      if (!ok) return
      const res = await rpc('group.delete', { id: grp.id }).catch(reportError)
      if (!res) return
      state.groups = res.groups
      state.servers = res.servers
      renderDynamicAreas()
      showToast(`已删除分组「${grp.name}」`, 'success')
    })
  })

  // Server events
  container.querySelectorAll<HTMLElement>('[data-server-id]').forEach((row) => {
    row.addEventListener('dblclick', (e) => {
      if ((e.target as Element).closest('button')) return
      void connectToServer(row.dataset.serverId!)
    })
  })
  container.querySelectorAll<HTMLButtonElement>('[data-srv-connect]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      void connectToServer(btn.dataset.srvConnect!)
    })
  })
  container.querySelectorAll<HTMLButtonElement>('[data-srv-test]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation()
      const id = btn.dataset.srvTest!
      showToast('正在测试 SSH 连通性…', 'info', 2000)
      try {
        const res = await rpc('server.test', { serverId: id }, 120_000)
        if (res.ok) showToast(`连接测试成功 · 延迟 ${res.latencyMs} ms`, 'success', 4000)
        else showToast(`连接测试失败：${res.error}`, 'error', 5500)
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'error')
      }
    })
  })
  container.querySelectorAll<HTMLButtonElement>('[data-srv-edit]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      const srv = state.servers.find((s) => s.id === btn.dataset.srvEdit)
      if (srv) openServerModal(state, modalActions, srv)
    })
  })
  container.querySelectorAll<HTMLButtonElement>('[data-srv-move]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      const srv = state.servers.find((s) => s.id === btn.dataset.srvMove)
      if (srv) openMoveGroupModal(state, modalActions, srv)
    })
  })
  container.querySelectorAll<HTMLButtonElement>('[data-srv-orca-term]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation()
      try {
        const res = await rpc('server.openInOrcaTerminal', { serverId: btn.dataset.srvOrcaTerm! })
        if (res.opened) {
          showToast('已在 Orca 原生终端打开 SSH 会话', 'success')
        } else {
          void navigator.clipboard?.writeText(res.command).catch(() => {})
          showToast(`${res.error || '无法直接打开终端'}，命令已复制：${res.command}`, 'warning', 5000)
        }
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'error')
      }
    })
  })
  container.querySelectorAll<HTMLButtonElement>('[data-srv-del]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation()
      const srv = state.servers.find((s) => s.id === btn.dataset.srvDel)
      if (!srv) return
      const ok = await openConfirmModal({
        title: '删除服务器',
        message: `确定删除服务器「${srv.name}」(${srv.username}@${srv.host}:${srv.port}) 及其加密凭据吗？`,
        confirmText: '删除',
        danger: true
      })
      if (!ok) return
      const res = await rpc('server.delete', { id: srv.id }).catch(reportError)
      if (!res) return
      state.servers = res.servers
      renderDynamicAreas()
      showToast(`已删除 ${srv.name}`, 'success')
    })
  })
}

function renderSftpTab(container: HTMLElement): void {
  const connectedSessions = state.sessions.filter((s) => s.status === 'connected')
  if (connectedSessions.length === 0) {
    container.innerHTML = `
      <div class="empty-state" style="flex:1;justify-content:center">
        <div>当前没有已连接的 SSH 会话</div>
        <div class="form-hint">请先在「主机分组」中双击连接任意服务器，即可在左侧浏览远程目录、直接上传/下载文件与文件夹，或双击文件本地编辑自动同步。</div>
        <button class="btn btn-primary" data-go-servers>返回主机列表</button>
      </div>
      ${renderSubPaneHtml()}
    `
    container.querySelector('[data-go-servers]')?.addEventListener('click', () => {
      state.leftTab = 'servers'
      renderLeftPane()
    })
    bindSubPaneEvents(container)
    return
  }

  if (!state.sftpSessionId || !connectedSessions.some((s) => s.sessionId === state.sftpSessionId)) {
    state.sftpSessionId = connectedSessions[0].sessionId
    void loadSftpDirectory(state.sftpSessionId, connectedSessions[0].cwd || '/')
    return
  }
  const activeSftpSession = connectedSessions.find((s) => s.sessionId === state.sftpSessionId)!

  const crumbs = state.sftpCwd === '/' ? [] : state.sftpCwd.split('/').filter(Boolean)
  const filterQ = state.sftpFilter.trim().toLowerCase()
  const visibleEntries = state.sftpEntries.filter((e) => !filterQ || e.name.toLowerCase().includes(filterQ))

  container.innerHTML = `
    <div class="sftp-session-bar">
      <select class="select" data-sftp-session style="flex:1">
        ${connectedSessions
          .map(
            (s) =>
              `<option value="${escapeHtml(s.sessionId)}" ${s.sessionId === state.sftpSessionId ? 'selected' : ''}>${escapeHtml(s.serverName)} (${escapeHtml(s.host)})</option>`
          )
          .join('')}
      </select>
    </div>
    <div class="pane-toolbar">
      <button class="btn btn-xs" data-sftp-up title="返回上级目录">↑</button>
      <button class="btn btn-xs" data-sftp-home title="回到主目录">~</button>
      <button class="btn btn-xs" data-sftp-root title="根目录">/</button>
      <button class="btn btn-xs" data-sftp-refresh title="刷新">↻</button>
      <button class="btn btn-xs ${state.sftpShowHidden ? 'btn-primary' : ''}" data-sftp-hidden title="显示/隐藏点文件">.*</button>
      <button class="btn btn-xs" data-sftp-new-file title="新建远程文件">+文件</button>
      <button class="btn btn-xs" data-sftp-new-dir title="新建远程文件夹">+目录</button>
      <button class="btn btn-xs btn-primary" data-sftp-upload-files title="上传本地文件到当前目录">上传文件</button>
      <button class="btn btn-xs btn-primary" data-sftp-upload-folder title="递归上传本地整个文件夹">上传文件夹</button>
    </div>
    <div class="sftp-breadcrumbs">
      ${
        state.sftpEditingPath
          ? `<input class="input" data-sftp-path-input value="${escapeHtml(state.sftpCwd)}" style="height:22px;font-family:var(--font-mono);font-size:11px" />`
          : `<button class="crumb-btn ${crumbs.length === 0 ? 'current' : ''}" data-crumb="/">/</button>
             ${crumbs
               .map((seg, i) => {
                 const full = '/' + crumbs.slice(0, i + 1).join('/')
                 return `<span class="crumb-sep">/</span><button class="crumb-btn ${i === crumbs.length - 1 ? 'current' : ''}" data-crumb="${escapeHtml(full)}">${escapeHtml(seg)}</button>`
               })
               .join('')}
             <button class="btn btn-ghost btn-xs" data-edit-path title="手动输入路径跳转" style="margin-left:auto">✎</button>`
      }
    </div>
    <div class="pane-toolbar" style="padding:4px 8px">
      <input class="input" style="height:22px" data-sftp-filter value="${escapeHtml(state.sftpFilter)}" placeholder="过滤当前目录文件…（双击文件本地编辑保存自动回传）" />
    </div>
    <div class="sftp-dropzone" id="sftp-dropzone">
      <div class="scroll-area">
        ${
          state.sftpLoading
            ? '<div class="empty-state"><div class="boot-spinner"></div><div>正在读取远程目录…</div></div>'
            : state.sftpError
              ? `<div class="empty-state"><div class="callout danger">${escapeHtml(state.sftpError)}</div><button class="btn" data-sftp-retry-list>重试</button></div>`
              : visibleEntries.length === 0
                ? '<div class="empty-state">当前目录为空（可直接拖拽本地文件到此处上传）</div>'
                : visibleEntries
                    .map(
                      (entry) => {
                        const isDir = entry.type === 'directory' || entry.linkTargetType === 'directory'
                        const isMedia = !isDir && isSystemOpenMediaFile(entry.name)
                        const dblTitle = isDir
                          ? '进入目录'
                          : isMedia
                            ? '下载并用系统默认程序打开（不回传）'
                            : '下载并用本地编辑器打开（保存自动上传）'
                        return `
                    <div class="sftp-row ${state.sftpSelectedPath === entry.path ? 'selected' : ''}" data-entry-path="${escapeHtml(entry.path)}" title="双击：${dblTitle}">
                      <span class="sftp-icon">${fileIcon(entry)}</span>
                      <div class="sftp-info">
                        <div class="sftp-name">${escapeHtml(entry.name)}</div>
                        <div class="sftp-meta">
                          <span>${entry.type === 'directory' ? '目录' : formatBytes(entry.size)}</span>
                          <span>${escapeHtml(entry.permissions)}</span>
                          <span>${escapeHtml(entry.owner)}</span>
                          <span>${formatDateTime(entry.mtime)}</span>
                        </div>
                      </div>
                      <div class="sftp-row-actions">
                        ${
                          isDir
                            ? ''
                            : isMedia
                              ? `<button class="btn btn-xs btn-primary" data-e-media="${escapeHtml(entry.path)}" title="下载并用系统默认程序打开（不回传）">开</button>`
                              : `<button class="btn btn-xs btn-primary" data-e-edit="${escapeHtml(entry.path)}" title="本地编辑并自动同步">编</button>`
                        }
                        <button class="btn btn-xs" data-e-dl="${escapeHtml(entry.path)}" title="下载到本地">下</button>
                        <button class="btn btn-xs" data-e-rename="${escapeHtml(entry.path)}" title="重命名">名</button>
                        <button class="btn btn-xs" data-e-chmod="${escapeHtml(entry.path)}" title="修改权限">权</button>
                        <button class="btn btn-xs" data-e-copy="${escapeHtml(entry.path)}" title="复制远程路径">复</button>
                        <button class="btn btn-xs btn-ghost" data-e-del="${escapeHtml(entry.path)}" title="删除">✕</button>
                      </div>
                    </div>
                  `
                      }
                    )
                    .join('')
        }
      </div>
    </div>
    ${renderSubPaneHtml()}
  `

  // Bind session selector
  container.querySelector<HTMLSelectElement>('[data-sftp-session]')?.addEventListener('change', (e) => {
    const nextId = (e.target as HTMLSelectElement).value
    const sess = state.sessions.find((s) => s.sessionId === nextId)
    void loadSftpDirectory(nextId, sess?.cwd || '/')
  })

  // Toolbar bindings
  container.querySelector('[data-sftp-up]')?.addEventListener('click', () => {
    void loadSftpDirectory(activeSftpSession.sessionId, parentRemotePath(state.sftpCwd))
  })
  container.querySelector('[data-sftp-home]')?.addEventListener('click', () => {
    void loadSftpDirectory(activeSftpSession.sessionId, activeSftpSession.homeDir || '/')
  })
  container.querySelector('[data-sftp-root]')?.addEventListener('click', () => {
    void loadSftpDirectory(activeSftpSession.sessionId, '/')
  })
  container.querySelector('[data-sftp-refresh]')?.addEventListener('click', () => {
    void loadSftpDirectory(activeSftpSession.sessionId, state.sftpCwd)
  })
  container.querySelector('[data-sftp-retry-list]')?.addEventListener('click', () => {
    void loadSftpDirectory(activeSftpSession.sessionId, state.sftpCwd)
  })
  container.querySelector('[data-sftp-hidden]')?.addEventListener('click', () => {
    state.sftpShowHidden = !state.sftpShowHidden
    void loadSftpDirectory(activeSftpSession.sessionId, state.sftpCwd)
  })
  container.querySelector('[data-sftp-upload-files]')?.addEventListener('click', () => void handleUploadFilesPicker())
  container.querySelector('[data-sftp-upload-folder]')?.addEventListener('click', () => void handleUploadFolderPicker())

  container.querySelector('[data-sftp-new-file]')?.addEventListener('click', async () => {
    const name = await openPromptModal({ title: '新建远程文件', label: '文件名', placeholder: '例如：config.yaml' })
    if (!name) return
    try {
      await rpc('sftp.createFile', { sessionId: activeSftpSession.sessionId, path: joinRemotePath(state.sftpCwd, name) })
      await loadSftpDirectory(activeSftpSession.sessionId, state.sftpCwd)
      showToast(`已创建文件 ${name}`, 'success')
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error')
    }
  })

  container.querySelector('[data-sftp-new-dir]')?.addEventListener('click', async () => {
    const name = await openPromptModal({ title: '新建远程文件夹', label: '文件夹名称', placeholder: '例如：logs' })
    if (!name) return
    try {
      await rpc('sftp.mkdir', { sessionId: activeSftpSession.sessionId, path: joinRemotePath(state.sftpCwd, name) })
      await loadSftpDirectory(activeSftpSession.sessionId, state.sftpCwd)
      showToast(`已创建目录 ${name}`, 'success')
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error')
    }
  })

  // Breadcrumbs & manual path jump
  container.querySelectorAll<HTMLButtonElement>('[data-crumb]').forEach((btn) => {
    btn.addEventListener('click', () => {
      void loadSftpDirectory(activeSftpSession.sessionId, btn.dataset.crumb!)
    })
  })
  container.querySelector('[data-edit-path]')?.addEventListener('click', () => {
    state.sftpEditingPath = true
    renderSftpTab(container)
    const inp = container.querySelector<HTMLInputElement>('[data-sftp-path-input]')
    inp?.focus()
    inp?.select()
  })
  const pathInp = container.querySelector<HTMLInputElement>('[data-sftp-path-input]')
  if (pathInp) {
    pathInp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        const target = pathInp.value.trim() || '/'
        state.sftpEditingPath = false
        void loadSftpDirectory(activeSftpSession.sessionId, target)
      } else if (e.key === 'Escape') {
        state.sftpEditingPath = false
        renderSftpTab(container)
      }
    })
    pathInp.addEventListener('blur', () => {
      state.sftpEditingPath = false
      renderSftpTab(container)
    })
  }

  // Filter input
  const filterInp = container.querySelector<HTMLInputElement>('[data-sftp-filter]')
  filterInp?.addEventListener('input', () => {
    state.sftpFilter = filterInp.value
    const pos = filterInp.selectionStart
    renderSftpTab(container)
    const next = container.querySelector<HTMLInputElement>('[data-sftp-filter]')
    if (next) {
      next.focus()
      if (pos !== null) next.setSelectionRange(pos, pos)
    }
  })

  // Drag-and-drop upload onto SFTP list
  const dropzone = container.querySelector<HTMLDivElement>('#sftp-dropzone')
  if (dropzone) {
    dropzone.addEventListener('dragover', (e) => {
      e.preventDefault()
      dropzone.classList.add('drag-over')
    })
    dropzone.addEventListener('dragleave', () => dropzone.classList.remove('drag-over'))
    dropzone.addEventListener('drop', (e) => {
      e.preventDefault()
      dropzone.classList.remove('drag-over')
      if (e.dataTransfer?.files?.length) {
        void uploadBrowserFiles(e.dataTransfer.files).catch(reportError)
      }
    })
  }

  // File rows
  const byPath = new Map(state.sftpEntries.map((e) => [e.path, e]))
  container.querySelectorAll<HTMLElement>('[data-entry-path]').forEach((row) => {
    const entry = byPath.get(row.dataset.entryPath!)
    if (!entry) return
    row.addEventListener('click', (e) => {
      if ((e.target as HTMLElement).closest('button')) return
      state.sftpSelectedPath = entry.path
      container.querySelectorAll('.sftp-row').forEach((r) => r.classList.toggle('selected', r === row))
    })
    row.addEventListener('dblclick', (e) => {
      if ((e.target as HTMLElement).closest('button')) return
      void handleDoubleClickEntry(entry)
    })
  })

  container.querySelectorAll<HTMLButtonElement>('[data-e-edit]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      void handleOpenRemoteForEdit(btn.dataset.eEdit!, false)
    })
  })
  container.querySelectorAll<HTMLButtonElement>('[data-e-media]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      const entry = byPath.get(btn.dataset.eMedia!)
      if (entry) void handleOpenRemoteMedia(entry)
    })
  })
  container.querySelectorAll<HTMLButtonElement>('[data-e-dl]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      const entry = byPath.get(btn.dataset.eDl!)
      if (entry) void handleDownloadEntry(entry, true)
    })
  })
  container.querySelectorAll<HTMLButtonElement>('[data-e-rename]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation()
      const entry = byPath.get(btn.dataset.eRename!)
      if (!entry) return
      const newName = await openPromptModal({ title: '重命名', label: '新名称', defaultValue: entry.name })
      if (!newName || newName === entry.name) return
      try {
        await rpc('sftp.rename', {
          sessionId: activeSftpSession.sessionId,
          oldPath: entry.path,
          newPath: joinRemotePath(parentRemotePath(entry.path), newName)
        })
        await loadSftpDirectory(activeSftpSession.sessionId, state.sftpCwd)
        showToast('重命名成功', 'success')
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'error')
      }
    })
  })
  container.querySelectorAll<HTMLButtonElement>('[data-e-chmod]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation()
      const entry = byPath.get(btn.dataset.eChmod!)
      if (!entry) return
      const nextMode = await openChmodModal(entry.path, entry.mode)
      if (nextMode === null) return
      try {
        await rpc('sftp.chmod', { sessionId: activeSftpSession.sessionId, path: entry.path, mode: nextMode })
        await loadSftpDirectory(activeSftpSession.sessionId, state.sftpCwd)
        showToast(`权限已更新为 ${nextMode.toString(8).padStart(4, '0')}`, 'success')
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'error')
      }
    })
  })
  container.querySelectorAll<HTMLButtonElement>('[data-e-copy]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      const p = btn.dataset.eCopy!
      void navigator.clipboard?.writeText(p).catch(() => {})
      showToast(`已复制路径：${p}`, 'info', 2200)
    })
  })
  container.querySelectorAll<HTMLButtonElement>('[data-e-del]').forEach((btn) => {
    btn.addEventListener('click', async (e) => {
      e.stopPropagation()
      const entry = byPath.get(btn.dataset.eDel!)
      if (!entry) return
      const isDir = entry.type === 'directory'
      const ok = await openConfirmModal({
        title: isDir ? '删除远程文件夹' : '删除远程文件',
        message: `确定永久删除远程${isDir ? '文件夹及其全部子文件' : '文件'} ${entry.path} 吗？此操作不可撤销。`,
        confirmText: '确认删除',
        danger: true
      })
      if (!ok) return
      try {
        await rpc('sftp.delete', { sessionId: activeSftpSession.sessionId, path: entry.path, isDirectory: isDir })
        await loadSftpDirectory(activeSftpSession.sessionId, state.sftpCwd)
        showToast(`已删除 ${entry.name}`, 'success')
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'error')
      }
    })
  })

  bindSubPaneEvents(container)
}

function renderSubPaneHtml(): string {
  const failedEdits = state.editSessions.filter((e) => e.status === 'permission_denied' || e.status === 'error').length
  const runningTransfers = state.transfers.filter((t) => t.status === 'running').length

  return `
    <div class="sftp-subpane">
      <div class="subpane-tabs">
        <div class="subpane-tab-group">
          <button class="btn btn-xs ${state.subPaneTab === 'edits' ? 'btn-primary' : 'btn-ghost'}" data-subtab="edits">
            活动编辑 (${state.editSessions.length})${failedEdits > 0 ? ` ⚠` : ''}
          </button>
          <button class="btn btn-xs ${state.subPaneTab === 'transfers' ? 'btn-primary' : 'btn-ghost'}" data-subtab="transfers">
            传输队列 (${state.transfers.length})${runningTransfers > 0 ? ` · ${runningTransfers}进行中` : ''}
          </button>
        </div>
        <div style="display:flex;gap:3px">
          ${state.subPaneTab === 'transfers' && state.transfers.length > 0 ? '<button class="btn btn-xs btn-ghost" data-clear-transfers>清理</button>' : ''}
          <button class="btn btn-xs btn-ghost" data-toggle-subpane>${state.subPaneTab === 'none' ? '展开' : '收起'}</button>
        </div>
      </div>
      ${
        state.subPaneTab === 'none'
          ? ''
          : `<div class="subpane-body">
              ${
                state.subPaneTab === 'edits'
                  ? state.editSessions.length === 0
                    ? '<div class="form-hint" style="padding:6px">双击左侧远程文件即可下载并用本地编辑器打开，保存后自动回传服务器。</div>'
                    : state.editSessions
                        .map((ed) => {
                          const st = editStatusLabel(ed.status)
                          return `
                            <div class="sync-card ${ed.status}">
                              <div class="sync-card-head">
                                <span class="sync-file">${escapeHtml(ed.fileName)}</span>
                                <span class="badge ${st.cls}">${st.text}</span>
                              </div>
                              <div class="sync-path" title="${escapeHtml(ed.remotePath)}">${escapeHtml(ed.serverName)}:${escapeHtml(ed.remotePath)}</div>
                              ${ed.lastError ? `<div class="sync-err-msg">${escapeHtml(ed.lastError)}</div>` : ''}
                              <div class="sync-actions">
                                <button class="btn btn-xs btn-primary" data-ed-retry="${escapeHtml(ed.editId)}">重新上传</button>
                                <button class="btn btn-xs" data-ed-open="${escapeHtml(ed.editId)}">打开本地</button>
                                <button class="btn btn-xs" data-ed-savecopy="${escapeHtml(ed.editId)}">另存副本</button>
                                ${ed.lastError ? `<button class="btn btn-xs" data-ed-detail="${escapeHtml(ed.editId)}">错误详情</button>` : ''}
                                <button class="btn btn-xs btn-ghost" data-ed-close="${escapeHtml(ed.editId)}">停止监听</button>
                              </div>
                            </div>
                          `
                        })
                        .join('')
                  : state.transfers.length === 0
                    ? '<div class="form-hint" style="padding:6px">暂无文件/文件夹传输记录。</div>'
                    : state.transfers
                        .slice(0, 30)
                        .map((tr) => {
                          const st = transferStatusLabel(tr.status)
                          const pct =
                            tr.totalBytes > 0
                              ? Math.min(100, Math.round((tr.transferredBytes / tr.totalBytes) * 100))
                              : tr.status === 'completed'
                                ? 100
                                : 0
                          const canOpenLocal = tr.direction === 'download' && tr.status === 'completed' && Boolean(tr.localPath)
                          return `
                            <div class="transfer-card"${canOpenLocal ? ` data-tr-card-open="${escapeHtml(tr.transferId)}" style="cursor:pointer" title="双击用系统默认程序打开"` : ''}>
                              <div class="transfer-card-head">
                                <span class="sync-file">${tr.direction === 'upload' ? '⬆' : '⬇'} ${escapeHtml(tr.name)}</span>
                                <span class="badge ${st.cls}">${st.text}</span>
                              </div>
                              <div class="sync-path">${formatBytes(tr.transferredBytes)} / ${formatBytes(tr.totalBytes)} · ${tr.completedFiles}/${tr.totalFiles} 文件</div>
                              <div class="progress-track">
                                <div class="progress-fill ${tr.status === 'completed' ? 'done' : tr.status === 'failed' || tr.status === 'partial_error' ? 'err' : ''}" style="width:${pct}%"></div>
                              </div>
                              ${tr.error ? `<div class="sync-err-msg">${escapeHtml(tr.error)}</div>` : ''}
                              ${
                                tr.failedFiles.length > 0
                                  ? `<div class="form-hint" style="margin-top:3px">失败明细：${escapeHtml(tr.failedFiles.slice(0, 3).map((f) => `${f.path}: ${f.reason}`).join('；'))}${tr.failedFiles.length > 3 ? ` 等 ${tr.failedFiles.length} 项` : ''}</div>`
                                  : ''
                              }
                              <div class="sync-actions">
                                ${canOpenLocal ? `<button class="btn btn-xs btn-primary" data-tr-open="${escapeHtml(tr.transferId)}">打开</button><button class="btn btn-xs" data-tr-reveal="${escapeHtml(tr.transferId)}">目录</button>` : ''}
                                ${tr.status === 'running' ? `<button class="btn btn-xs btn-danger" data-tr-cancel="${escapeHtml(tr.transferId)}">取消</button>` : ''}
                                ${tr.localPath !== '(浏览器拖拽/选择)' && (tr.status === 'failed' || tr.status === 'partial_error' || tr.status === 'cancelled') ? `<button class="btn btn-xs btn-primary" data-tr-retry="${escapeHtml(tr.transferId)}">重试</button>` : ''}
                              </div>
                            </div>
                          `
                        })
                        .join('')
              }
            </div>`
      }
    </div>
  `
}

function bindSubPaneEvents(container: HTMLElement): void {
  container.querySelectorAll<HTMLButtonElement>('[data-subtab]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.subPaneTab = btn.dataset.subtab as 'edits' | 'transfers'
      renderLeftPane()
    })
  })
  container.querySelector('[data-toggle-subpane]')?.addEventListener('click', () => {
    state.subPaneTab = state.subPaneTab === 'none' ? 'edits' : 'none'
    renderLeftPane()
  })
  container.querySelector('[data-clear-transfers]')?.addEventListener('click', async () => {
    const res = await rpc('transfer.clearFinished').catch(reportError)
    if (!res) return
    state.transfers = res.transfers
    renderLeftPane()
  })

  // Edit sync actions
  container.querySelectorAll<HTMLButtonElement>('[data-ed-retry]').forEach((btn) => {
    btn.addEventListener('click', () => void handleRetryEditUpload(btn.dataset.edRetry!))
  })
  container.querySelectorAll<HTMLButtonElement>('[data-ed-open]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const res = await rpc('edit.reopenLocal', { editId: btn.dataset.edOpen! })
        showToast(res.warning || `已在 ${res.editorUsed} 中打开本地副本`, res.warning ? 'warning' : 'info')
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'error')
      }
    })
  })
  container.querySelectorAll<HTMLButtonElement>('[data-ed-savecopy]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await saveEditCopyWithFallback(state, btn.dataset.edSavecopy!)
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'error')
      }
    })
  })
  container.querySelectorAll<HTMLButtonElement>('[data-ed-detail]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const edit = state.editSessions.find((e) => e.editId === btn.dataset.edDetail)
      if (edit) openEditErrorModal(edit, modalActions, state)
    })
  })
  container.querySelectorAll<HTMLButtonElement>('[data-ed-close]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const editId = btn.dataset.edClose!
      const res = await rpc('edit.close', { editId, deleteCache: false }).catch(reportError)
      if (!res) return
      state.editSessions = res.editSessions
      state.uploadAlerts = state.uploadAlerts.filter((a) => a.editId !== editId)
      renderDynamicAreas()
    })
  })

  // Transfer actions
  const openTransferLocal = async (transferId: string, revealInFolder: boolean) => {
    try {
      await rpc('transfer.openLocal', { transferId, revealInFolder })
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error', 5000)
    }
  }
  container.querySelectorAll<HTMLElement>('[data-tr-card-open]').forEach((card) => {
    card.addEventListener('dblclick', (e) => {
      if ((e.target as HTMLElement).closest('button')) return
      void openTransferLocal(card.dataset.trCardOpen!, false)
    })
  })
  container.querySelectorAll<HTMLButtonElement>('[data-tr-open]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      void openTransferLocal(btn.dataset.trOpen!, false)
    })
  })
  container.querySelectorAll<HTMLButtonElement>('[data-tr-reveal]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      void openTransferLocal(btn.dataset.trReveal!, true)
    })
  })
  container.querySelectorAll<HTMLButtonElement>('[data-tr-cancel]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      await rpc('transfer.cancel', { transferId: btn.dataset.trCancel! }).catch(reportError)
    })
  })
  container.querySelectorAll<HTMLButtonElement>('[data-tr-retry]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await rpc('transfer.retry', { transferId: btn.dataset.trRetry! }, 120_000)
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'error')
      }
    })
  })
}

function renderSessionTabbar(): void {
  const el = document.getElementById('session-tabbar')
  if (!el) return
  const active = state.sessions.find((s) => s.sessionId === state.activeSessionId)

  el.innerHTML = `
    <div class="session-tabs-scroll">
      ${
        state.sessions.length === 0
          ? '<span class="form-hint" style="padding:0 6px">暂无打开的终端会话</span>'
          : state.sessions
              .map(
                (s) => `
              <div class="session-tab ${s.sessionId === state.activeSessionId ? 'active' : ''}" data-sess-tab="${escapeHtml(s.sessionId)}">
                <span class="status-dot ${s.status}"></span>
                <span class="session-tab-label">${escapeHtml(s.serverName)}</span>
                <button class="session-tab-close" data-sess-close="${escapeHtml(s.sessionId)}" title="断开并关闭">✕</button>
              </div>
            `
              )
              .join('')
      }
    </div>
    ${
      active
        ? `<div class="session-toolbar-actions">
            <button class="btn btn-xs" data-term-sftp title="打开此会话的文件管理">文件管理</button>
            <button class="btn btn-xs" data-term-clear title="清屏 (Cmd/Ctrl+K)">清屏</button>
            <button class="btn btn-xs" data-term-reconnect title="重新连接">重连</button>
            <button class="btn btn-xs" data-term-orca title="在 Orca 原生终端打开">Orca 终端</button>
            <button class="btn btn-xs btn-danger" data-term-disconnect title="断开会话">断开</button>
          </div>`
        : ''
    }
  `

  el.querySelectorAll<HTMLElement>('[data-sess-tab]').forEach((tab) => {
    tab.addEventListener('click', async (e) => {
      if ((e.target as HTMLElement).closest('[data-sess-close]')) return
      const id = tab.dataset.sessTab!
      state.activeSessionId = id
      renderSessionTabbar()
      await terminals.setActive(id)
      if (state.activeSessionId === id && state.leftTab === 'sftp' && state.sftpSessionId !== id) {
        const s = state.sessions.find((x) => x.sessionId === id)
        if (s?.status === 'connected') void loadSftpDirectory(id, s.cwd || '/')
      }
    })
  })
  el.querySelectorAll<HTMLButtonElement>('[data-sess-close]').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      void disconnectSession(btn.dataset.sessClose!)
    })
  })

  if (active) {
    el.querySelector('[data-term-sftp]')?.addEventListener('click', () => {
      state.leftCollapsed = false
    document.getElementById('split-resizer')!.style.display = ''
      document.getElementById('left-pane')?.classList.remove('collapsed')
      state.leftTab = 'sftp'
      void loadSftpDirectory(active.sessionId, active.cwd || '/')
    })
    el.querySelector('[data-term-clear]')?.addEventListener('click', () => terminals.clear(active.sessionId))
    el.querySelector('[data-term-reconnect]')?.addEventListener('click', () => void reconnectSession(active.sessionId))
    el.querySelector('[data-term-disconnect]')?.addEventListener('click', () => void disconnectSession(active.sessionId))
    el.querySelector('[data-term-orca]')?.addEventListener('click', async () => {
      const res = await rpc('server.openInOrcaTerminal', { serverId: active.serverId }).catch(reportError)
      if (!res) return
      if (res.opened) showToast('已在 Orca 原生终端打开 SSH 会话', 'success')
      else showToast(res.error || `命令：${res.command}`, 'warning', 5000)
    })
  }
}

function renderAlertStack(): void {
  const host = document.getElementById('alert-stack-host')
  if (!host) return
  if (state.uploadAlerts.length === 0) {
    host.innerHTML = ''
    return
  }

  host.innerHTML = `
    <div class="alert-stack">
      ${state.uploadAlerts
        .map(
          (a) => `
        <div class="alert-banner">
          <div class="alert-banner-body">
            <div class="alert-banner-title">${a.isPermissionDenied ? '⚠ 权限不足 · 自动上传失败' : '⚠ 远程文件自动上传失败'}</div>
            <div class="alert-banner-desc">${escapeHtml(a.message)}</div>
            <div class="alert-banner-note">本地已保存副本完整保留于：${escapeHtml(a.localPath)}</div>
          </div>
          <div class="alert-banner-actions">
            <button class="btn btn-xs btn-primary" data-al-retry="${escapeHtml(a.editId)}">重试上传</button>
            <button class="btn btn-xs" data-al-save="${escapeHtml(a.editId)}">另存本地副本</button>
            <button class="btn btn-xs" data-al-detail="${escapeHtml(a.editId)}">错误详情</button>
            <button class="btn btn-xs btn-ghost" data-al-dismiss="${escapeHtml(a.editId)}">忽略</button>
          </div>
        </div>
      `
        )
        .join('')}
    </div>
  `

  host.querySelectorAll<HTMLButtonElement>('[data-al-retry]').forEach((btn) => {
    btn.addEventListener('click', () => void handleRetryEditUpload(btn.dataset.alRetry!))
  })
  host.querySelectorAll<HTMLButtonElement>('[data-al-save]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        await saveEditCopyWithFallback(state, btn.dataset.alSave!)
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'error')
      }
    })
  })
  host.querySelectorAll<HTMLButtonElement>('[data-al-detail]').forEach((btn) => {
    btn.addEventListener('click', () => {
      const edit = state.editSessions.find((e) => e.editId === btn.dataset.alDetail)
      if (edit) openEditErrorModal(edit, modalActions, state)
    })
  })
  host.querySelectorAll<HTMLButtonElement>('[data-al-dismiss]').forEach((btn) => {
    btn.addEventListener('click', () => {
      state.uploadAlerts = state.uploadAlerts.filter((a) => a.editId !== btn.dataset.alDismiss)
      renderAlertStack()
    })
  })
}

let quickGroupId: string | undefined

function renderWelcomeView(): void {
  const el = document.getElementById('welcome-view')
  if (!el) return
  if (state.activeSessionId) {
    el.style.display = 'none'
    return
  }
  el.style.display = 'flex'

  const groups = quickConnectGroups(state.groups, state.servers)
  if (!groups.some(group => group.id === quickGroupId)) {
    quickGroupId = groups.reduce((latest, group) =>
      (group.servers[0].lastConnectedAt ?? 0) > (latest.servers[0].lastConnectedAt ?? 0) ? group : latest,
      groups[0]
    )?.id
  }

  el.innerHTML = `
    <div class="welcome-card">
      <h2 class="welcome-title">SSH 管理工作台</h2>
      <p class="welcome-sub">
        双击左侧主机即可连接，连接后可在「文件管理」中传输和编辑文件。
      </p>
      <div class="welcome-actions">
        <button class="btn btn-primary" data-w-new>+ 新建 SSH 主机</button>
        <button class="btn" data-w-import>导入本机 ~/.ssh/config</button>
        <button class="btn" data-w-settings>编辑器与连接设置</button>
      </div>
      ${
        groups.length
          ? `<div class="quick-header">
               <strong>快速连接</strong>
               <select class="select" data-quick-group aria-label="快速连接分组">
                 ${groups.map(group => `<option value="${escapeHtml(group.id)}"${group.id === quickGroupId ? ' selected' : ''}>${escapeHtml(group.name)} (${group.servers.length})</option>`).join('')}
               </select>
             </div>
             <div class="recent-list"></div>`
          : ''
      }
    </div>
  `

  el.querySelector('[data-w-new]')?.addEventListener('click', () => openServerModal(state, modalActions))
  el.querySelector('[data-w-import]')?.addEventListener('click', () => void openSshConfigImportModal(state, modalActions))
  el.querySelector('[data-w-settings]')?.addEventListener('click', () => openSettingsModal(state, modalActions))
  const select = el.querySelector<HTMLSelectElement>('[data-quick-group]')
  if (!select) return
  const list = el.querySelector<HTMLElement>('.recent-list')!
  const showGroup = () => {
    const group = groups[select.selectedIndex]
    quickGroupId = group.id
    list.innerHTML = group.servers.map(server => `
      <button type="button" class="recent-item" data-w-connect="${escapeHtml(server.id)}">
        ${renderServerLabel(server)}
        <span class="mini-chip">${authBadgeLabel(server.authType)}</span>
        <span class="btn btn-xs btn-primary">连接</span>
      </button>
    `).join('')
    list.scrollTop = 0
  }
  showGroup()
  select.addEventListener('change', showGroup)
  list.addEventListener('click', event => {
    const item = (event.target as Element).closest<HTMLElement>('[data-w-connect]')
    if (item) void connectToServer(item.dataset.wConnect!)
  })
}

// ---- Worker Event Subscriptions & Bootstrap ----

function subscribeWorkerEvents(): void {
  onWorkerEvent('knownHosts.updated', ({ knownHosts }) => { state.knownHosts = knownHosts })
  onWorkerEvent('terminal.data', ({ sessionId, data, seq }) => {
    terminals.write(sessionId, data, seq)
  })

  onWorkerEvent('session.updated', ({ session }) => {
    upsertSession(session)
    renderTopbar()
    renderSessionTabbar()
    renderLeftPane()
  })

  onWorkerEvent('session.removed', ({ sessionId }) => {
    state.sessions = state.sessions.filter((s) => s.sessionId !== sessionId)
    terminals.disposeSession(sessionId)
    if (state.activeSessionId === sessionId) {
      state.activeSessionId = state.sessions[0]?.sessionId ?? null
      void terminals.setActive(state.activeSessionId)
    }
    renderDynamicAreas()
  })

  onWorkerEvent('ssh.prompt.closed', ({ promptId }) => {
    for (const modal of document.querySelectorAll<HTMLElement>('[data-prompt-id]')) {
      if (modal.dataset.promptId === promptId) modal.querySelector<HTMLButtonElement>('[data-modal-close]')?.click()
    }
  })

  onWorkerEvent('ssh.auth.prompt', (payload) => {
    openAuthPromptModal(payload)
  })

  onWorkerEvent('ssh.hostkey.prompt', (payload) => {
    openHostKeyModal(payload)
  })

  onWorkerEvent('transfer.updated', ({ task }) => {
    const idx = state.transfers.findIndex((t) => t.transferId === task.transferId)
    if (idx >= 0) state.transfers[idx] = task
    else {
      state.transfers.unshift(task)
      if (state.transfers.length > 100) {
        const oldest = [...state.transfers].reverse().find(t => t.status !== 'running' && t.status !== 'queued')
        if (oldest) state.transfers.splice(state.transfers.indexOf(oldest), 1)
      }
    }
    renderTopbar()
    if (state.leftTab === 'sftp') renderLeftPane()
  })

  onWorkerEvent('edit.session.updated', ({ editSession }) => {
    upsertEditSession(editSession)
    renderTopbar()
    renderAlertStack()
    if (state.leftTab === 'sftp') renderLeftPane()
  })

  onWorkerEvent('edit.upload.failed', ({ editSession, isPermissionDenied, message, detail }) => {
    upsertEditSession(editSession)
    state.uploadAlerts = state.uploadAlerts.filter((a) => a.editId !== editSession.editId)
    state.uploadAlerts.unshift({
      editId: editSession.editId,
      fileName: editSession.fileName,
      remotePath: editSession.remotePath,
      serverName: editSession.serverName,
      localPath: editSession.localPath,
      isPermissionDenied,
      message,
      detail
    })
    renderTopbar()
    renderAlertStack()
    if (state.leftTab === 'sftp') renderLeftPane()
    showToast(message, 'error', 6500)
  })

  onWorkerEvent('forward.updated', ({ forwards }) => {
    state.portForwards = forwards
  })

  onWorkerEvent('settings.updated', ({ settings }) => {
    state.settings = settings
    const changed = state.sftpShowHidden !== settings.showHiddenFiles
    state.sftpShowHidden = settings.showHiddenFiles
    if (changed && state.sftpSessionId) void loadSftpDirectory(state.sftpSessionId, state.sftpCwd)
  })

  window.orca?.on?.('theme', ({ colorScheme }) => {
    state.theme = colorScheme
    terminals.updateTheme(colorScheme)
  })
}

async function init(): Promise<void> {
  try {
    const boot = await rpc('app.bootstrap')
    applyBootstrap(state, boot)
    mountShell()
    renderDynamicAreas()
    if (state.activeSessionId) {
      await terminals.setActive(state.activeSessionId)
      if (state.sftpSessionId) void loadSftpDirectory(state.sftpSessionId, state.sftpCwd)
    }
  } catch (err) {
    const app = document.getElementById('app')!
    app.innerHTML = `
      <div class="boot-screen">
        <div class="callout danger" style="max-width:420px">
          <strong>SSH 管理插件初始化失败</strong>
          <div style="margin-top:4px">${escapeHtml(err instanceof Error ? err.message : String(err))}</div>
        </div>
        <button class="btn btn-primary" id="retry-boot">重试初始化</button>
      </div>
    `
    document.getElementById('retry-boot')?.addEventListener('click', () => void init())
  }
}

subscribeWorkerEvents()
void init()
