import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, rename, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import type { PluginRequestInput, PluginRequestOutput, PluginRequests } from 'orca'
import type { OrcaWorkerApi, PanelRequestContext } from 'orca/worker'
import { basenameRemotePath, isSystemOpenMediaFile, normalizeRemotePath, toJson } from '../shared/format.ts'
import type { BootstrapState, PortForwardConfig, SshServerInput } from '../shared/types.ts'
import { EditSyncManager, type EditSyncOptions } from './edit-sync.ts'
import {
  defaultDownloadDirectory,
  defaultLocalDialogAdapter,
  expandLocalPath,
  openPathWithSystemApp,
  validateLocalPathInput,
  type LocalDialogAdapter
} from './local-dialogs.ts'
import { checkName, localDirectory } from './local-files.ts'
import { SftpManager } from './sftp-manager.ts'
import { scanLocalSshConfig } from './ssh-config-parser.ts'
import { SshSessionManager, type SshManagerOptions } from './ssh-manager.ts'
import { PluginStore } from './store.ts'

export interface WorkerRuntime {
  store: PluginStore
  ssh: SshSessionManager
  sftp: SftpManager
  editSync: EditSyncManager
  dispose(): Promise<void>
}

export interface RegisterWorkerDeps {
  dialogs?: LocalDialogAdapter
  sshOptions?: SshManagerOptions
  editSyncOptions?: EditSyncOptions
  mediaCacheRootDir?: string
}

export function registerWorkerHandlers(orca: OrcaWorkerApi, deps: RegisterWorkerDeps = {}): WorkerRuntime {
  const dialogs = deps.dialogs ?? defaultLocalDialogAdapter
  const store = new PluginStore(orca)
  const ssh = new SshSessionManager(orca, store, deps.sshOptions)
  const sftp = new SftpManager(orca, ssh)
  const editSync = new EditSyncManager(orca, store, ssh, sftp, dialogs, deps.editSyncOptions)
  const mediaCacheRootDir = deps.mediaCacheRootDir ?? path.join(os.homedir(), '.orca-ssh-manager', 'media-cache')
  const openingMedia = new Map<string, Promise<PluginRequestOutput<'media.openRemote'>>>()

  ssh.onSessionEnd = id => {
    editSync.pauseSession(id)
    sftp.cancelSession(id)
  }

  // Listen to settings changes from Orca Settings UI
  orca.settings.onDidChange(() => {
    void store.getSettings().then((settings) => {
      orca.panels.post('settings.updated', { settings })
    })
  })

  // Orca validates replies as JSON too, including optional fields in nested profiles.
  function handle<K extends keyof PluginRequests>(
    name: K,
    handler: (input: PluginRequestInput<K>, context: PanelRequestContext) => Promise<PluginRequestOutput<K>>
  ): void {
    orca.panels.handle(name, async (input, context) => toJson(await handler(input, context)))
  }

  // ---- Bootstrap & Settings ----
  handle('app.bootstrap', async (): Promise<BootstrapState> => {
    const [groups, servers, knownHosts, settings, secretsProtection] = await Promise.all([
      store.listGroups(),
      store.listServers(),
      store.listKnownHosts(),
      store.getSettings(),
      store.getSecretsProtection()
    ])
    return {
      groups,
      servers,
      knownHosts,
      sessions: ssh.listSessions(),
      transfers: sftp.listTransfers(),
      editSessions: editSync.listSessions(),
      portForwards: ssh.portForwards.list(),
      settings,
      secretsProtection,
      platform: process.platform
    }
  })

  handle('settings.update', async (patch) => {
    const settings = await store.updateSettings(patch)
    orca.panels.post('settings.updated', { settings })
    return settings
  })

  // ---- Groups CRUD ----
  handle('group.save', async (input) => store.saveGroup(input))
  handle('group.delete', async ({ id, moveServersToGroupId }) =>
    store.deleteGroup(id, moveServersToGroupId)
  )
  handle('group.toggleCollapse', async ({ id, collapsed }) => ({
    groups: await store.toggleGroupCollapse(id, collapsed)
  }))
  handle('group.setAllCollapsed', async ({ collapsed }) => ({
    groups: await store.setAllGroupsCollapsed(collapsed)
  }))

  // ---- Servers CRUD ----
  handle('server.save', async (input) => store.saveServer(input))
  handle('server.delete', async ({ id }) => ({
    servers: await store.deleteServer(id)
  }))
  handle('server.moveGroup', async ({ serverId, groupId }) => ({
    servers: await store.moveServerToGroup(serverId, groupId)
  }))
  handle('server.toggleFavorite', async ({ serverId, favorite }) => ({
    servers: await store.toggleServerFavorite(serverId, favorite)
  }))
  handle('server.duplicate', async ({ serverId }) => store.duplicateServer(serverId))
  handle('server.test', async (input, { signal }) => ssh.testConnection(input, signal))
  handle('server.openInOrcaTerminal', async ({ serverId }) => ssh.openInOrcaTerminal(serverId))

  // ---- ~/.ssh/config Import ----
  handle('sshConfig.scan', async (input) => {
    const existing = await store.listServers()
    return scanLocalSshConfig(input?.configPath, existing)
  })

  handle('sshConfig.import', async ({ candidates, groupId, overwriteExisting }) => {
    let importedCount = 0
    let skippedCount = 0
    const aliasToServerId = new Map<string, string>()

    // Map existing servers by name for ProxyJump resolution
    const initialServers = await store.listServers()
    for (const s of initialServers) {
      aliasToServerId.set(s.name.toLowerCase(), s.id)
    }

    // Resolve the requested route before writing anything. An unresolved jump must never become a direct connection.
    const byAlias = new Map(candidates.map(c => [c.alias.toLowerCase(), c]))
    const ordered: typeof candidates = []
    const visiting = new Set<string>()
    const visited = new Set<string>()
    const jumpAliases = new Map<string, string>()
    const visit = (c: typeof candidates[number]) => {
      const alias = c.alias.toLowerCase()
      if (visited.has(alias)) return
      if (visiting.has(alias) || visiting.size >= 5) throw new Error('ProxyJump 存在循环或超过 5 层')
      visiting.add(alias)
      if (c.alreadyExists && !overwriteExisting) {
        if (c.existingServerId) aliasToServerId.set(alias, c.existingServerId)
        skippedCount++
      } else {
        if (c.proxyJump) {
          const spec = c.proxyJump.match(/^(?:([^@,]+)@)?([^@,:]+)(?::(\d+))?$/)
          if (!spec) throw new Error('请将复杂 ProxyJump 拆为逐层引用的主机别名：' + c.alias)
          const jump = spec[2].toLowerCase()
          const candidate = byAlias.get(jump)
          if (candidate) visit(candidate)
          const target = candidate && (!candidate.alreadyExists || overwriteExisting) ? candidate :
            initialServers.find(s => s.id === aliasToServerId.get(jump))
          if (!target || (spec[1] && spec[1] !== target.username) || (spec[3] && Number(spec[3]) !== target.port)) {
            throw new Error('跳板机未选中或账号、端口不匹配：' + c.proxyJump)
          }
          jumpAliases.set(alias, jump)
        }
        ordered.push(c)
      }
      visiting.delete(alias)
      visited.add(alias)
    }
    candidates.forEach(visit)
    for (const c of ordered) {
      const jump = jumpAliases.get(c.alias.toLowerCase())
      const authType: SshServerInput['authType'] = c.identityFile ? 'privateKey' : 'agent'
      const portForwards: PortForwardConfig[] = (c.localForwards ?? []).map((lf, idx) => ({
        id: `pf_${randomUUID().slice(0, 8)}`,
        name: `Local ${lf.bindPort} → ${lf.targetHost}:${lf.targetPort}${idx > 0 ? ` #${idx + 1}` : ''}`,
        type: 'local',
        bindHost: lf.bindHost,
        bindPort: lf.bindPort,
        targetHost: lf.targetHost,
        targetPort: lf.targetPort
      }))

      const res = await store.saveServer({
        id: overwriteExisting ? c.existingServerId : undefined,
        name: c.alias,
        groupId: groupId ?? null,
        host: c.host,
        port: c.port,
        username: c.username,
        authType,
        privateKeyPath: c.identityFile,
        agentForward: c.forwardAgent ?? false,
        jumpHostId: jump ? aliasToServerId.get(jump) : null,
        privateKeyText: c.identityFile && overwriteExisting ? null : undefined,
        keepaliveIntervalSec: c.serverAliveInterval,
        tags: ['ssh-config'],
        portForwards
      })
      aliasToServerId.set(c.alias.toLowerCase(), res.server.id)
      importedCount++
    }

    return { importedCount, skippedCount, servers: await store.listServers() }
  })

  async function suggestedManualDownloadDir(): Promise<string> {
    const settings = await store.getSettings()
    if (settings.defaultDownloadDir && settings.defaultDownloadDir.trim()) {
      return expandLocalPath(settings.defaultDownloadDir)
    }
    return path.join(os.homedir(), 'Downloads')
  }

  // ---- Local OS Pickers ----
  handle('local.pickFiles', async (input) => {
    const defaultDir = input?.defaultDir
    const res = await dialogs.pickFiles({ multiple: input?.multiple ?? true, title: input?.title, defaultDir })
    return { ...res, defaultDir: defaultDir || os.homedir() }
  })
  handle('local.pickFolder', async (input) => {
    const defaultDir = input?.defaultDir ?? (await suggestedManualDownloadDir())
    const res = await dialogs.pickFolder({ title: input?.title, defaultDir })
    return { ...res, defaultDir }
  })
  handle('local.pickKeyFile', async () => {
    const defaultDir = path.join(os.homedir(), '.ssh')
    const res = await dialogs.pickFiles({
      multiple: false,
      title: '选择 SSH 私钥文件',
      defaultDir
    })
    return {
      cancelled: res.cancelled,
      path: res.paths[0],
      error: res.error,
      fallbackRequired: res.fallbackRequired,
      defaultDir
    }
  })
  handle('local.validatePath', async (input) =>
    validateLocalPathInput(input.path, input.kind, input.requireWritable)
  )

  // ---- Known Hosts & Prompts ----
  handle('knownHosts.remove', async ({ hostPort }) => ({
    knownHosts: await store.removeKnownHost(hostPort)
  }))
  handle('ssh.auth.respond', async ({ promptId, answers, cancelled }) => ({
    ok: ssh.respondAuthPrompt(promptId, answers, cancelled)
  }))
  handle('ssh.hostkey.respond', async ({ promptId, accepted }) => ({
    ok: ssh.respondHostKeyPrompt(promptId, accepted)
  }))

  // ---- SSH Sessions & Terminal ----
  handle('session.connect', async ({ serverId, cols, rows }, { signal }) => ({
    session: await ssh.connect(serverId, cols, rows, undefined, signal)
  }))
  handle('session.disconnect', async ({ sessionId }) => ({
    ok: await ssh.disconnect(sessionId)
  }))
  handle('session.reconnect', async ({ sessionId, cols, rows }, { signal }) => ({
    session: await ssh.reconnect(sessionId, cols, rows, signal)
  }))
  handle('session.attach', async ({ sessionId }) => ssh.attach(sessionId))
  handle('terminal.write', async ({ sessionId, data }) => ({
    ok: ssh.writeTerminal(sessionId, data)
  }))
  handle('terminal.resize', async ({ sessionId, cols, rows }) => ({
    ok: ssh.resizeTerminal(sessionId, cols, rows)
  }))

  // ---- Port Forwarding ----
  handle('forward.list', async (input) => ({
    forwards: ssh.portForwards.list(input?.sessionId)
  }))
  handle('forward.start', async ({ sessionId, config, persistToServer }) => {
    const cfg: PortForwardConfig = {
      ...config,
      id: config.id || `pf_${randomUUID().slice(0, 8)}`,
      bindHost: config.bindHost || '127.0.0.1'
    }
    const forward = await ssh.startPortForward(sessionId, cfg)
    if (persistToServer) {
      const sess = ssh.getSession(sessionId)
      if (sess) {
        try {
          await store.upsertPortForwardConfig(sess.info.serverId, cfg)
        } catch (err) {
          await ssh.stopPortForward(sessionId, cfg.id)
          throw err
        }
      }
    }
    return { forward, forwards: ssh.portForwards.list() }
  })
  handle('forward.stop', async ({ sessionId, forwardId }) => {
    await ssh.stopPortForward(sessionId, forwardId)
    return { forwards: ssh.portForwards.list() }
  })
  handle('forward.removeConfig', async ({ serverId, forwardId }) => ({
    servers: await store.removePortForwardConfig(serverId, forwardId)
  }))

  // ---- SFTP ----
  handle('sftp.list', async ({ sessionId, path: dirPath, showHidden }) =>
    sftp.listDirectory(sessionId, dirPath, showHidden)
  )
  handle('sftp.mkdir', async ({ sessionId, path: remotePath }) => ({
    ok: true,
    path: await sftp.mkdir(sessionId, remotePath)
  }))
  handle('sftp.createFile', async ({ sessionId, path: remotePath, content }) => ({
    ok: true,
    path: await sftp.createFile(sessionId, remotePath, content)
  }))
  handle('sftp.rename', async ({ sessionId, oldPath, newPath }) => {
    await sftp.rename(sessionId, oldPath, newPath)
    return { ok: true }
  })
  handle('sftp.delete', async ({ sessionId, path: remotePath, isDirectory }) => {
    await sftp.delete(sessionId, remotePath, isDirectory)
    return { ok: true }
  })
  handle('sftp.chmod', async ({ sessionId, path: remotePath, mode }) => {
    await sftp.chmod(sessionId, remotePath, mode)
    return { ok: true }
  })
  handle('sftp.uploadLocalPaths', async ({ sessionId, remoteDir, localPaths }) => ({
    tasks: await sftp.uploadLocalPaths(sessionId, remoteDir, localPaths)
  }))
  handle('sftp.uploadInlineFiles', async ({ sessionId, remoteDir, files }) => ({
    task: await sftp.uploadInlineFiles(sessionId, remoteDir, files)
  }))
  handle('sftp.downloadToLocal', async ({ sessionId, remotePath, isDirectory, localDestDir, pickFolder, requireExistingWritableDir }) => {
    let destDir = localDestDir
    if (!destDir && pickFolder) {
      const defaultDir = await suggestedManualDownloadDir()
      const picked = await dialogs.pickFolder({
        title: isDirectory ? '选择远程文件夹的本地保存目录' : '选择远程文件的本地保存目录',
        defaultDir
      })
      if (picked.error || picked.fallbackRequired) {
        return {
          cancelled: false,
          needsManualPath: true,
          defaultDir,
          error: picked.error
        }
      }
      if (picked.cancelled || !picked.path) {
        return { cancelled: true }
      }
      destDir = picked.path
    }
    if (!destDir) {
      const settings = await store.getSettings()
      destDir = defaultDownloadDirectory(settings.defaultDownloadDir)
    } else if (requireExistingWritableDir) {
      const check = await validateLocalPathInput(destDir, 'dir', true)
      if (!check.ok) throw new Error(check.error || '本地目录不可用')
      destDir = check.resolvedPath!
    }
    const task = await sftp.downloadToLocal(sessionId, remotePath, isDirectory, destDir)
    return { cancelled: false, task }
  })
  // ---- Transfers ----
  handle('transfer.cancel', async ({ transferId }) => ({
    ok: sftp.cancelTransfer(transferId)
  }))
  handle('transfer.retry', async ({ transferId }) => ({
    task: await sftp.retryTransfer(transferId)
  }))
  handle('transfer.clearFinished', async () => ({
    transfers: sftp.clearFinishedTransfers()
  }))
  handle('transfer.openLocal', async ({ transferId, revealInFolder }) => {
    const task = sftp.getTransfer(transferId)
    if (!task) throw new Error('传输记录不存在或已清理')
    if (task.direction !== 'download') throw new Error('仅下载任务支持打开本地文件或目录')
    if (task.status !== 'completed') throw new Error('传输尚未完成，无法打开')
    if (!task.localPath) throw new Error('缺少本地保存路径')
    const target = revealInFolder ? path.dirname(task.localPath) : task.localPath
    const kind = revealInFolder ? 'folder' : task.kind === 'folder' ? 'folder' : 'file'
    const used = dialogs.openWithSystem
      ? await dialogs.openWithSystem(target, kind)
      : await openPathWithSystemApp(target, kind)
    return { ok: true, openedPath: used.resolvedPath, opener: used.command }
  })

  // ---- Remote Media/Document Open via OS Default App (zero edit-sync watch) ----
  async function openRemoteMediaFile(sessionId: string, rawRemotePath: string): Promise<PluginRequestOutput<'media.openRemote'>> {
    const liveSession = ssh.getSession(sessionId)
    if (!liveSession || liveSession.info.status !== 'connected') {
      throw new Error('SSH 会话未连接，无法打开远程媒体文件')
    }
    const normalizedRemote = normalizeRemotePath(rawRemotePath)
    const { stats } = await sftp.statEntry(sessionId, normalizedRemote)
    if (stats.isDirectory()) return { navigatedDir: normalizedRemote }
    if (!stats.isFile()) throw new Error('仅支持打开普通媒体文件')

    const fileName = checkName(basenameRemotePath(normalizedRemote))
    if (!isSystemOpenMediaFile(fileName)) {
      throw new Error('该文件类型不支持直接调用系统媒体程序打开')
    }
    if (!Number.isSafeInteger(stats.size) || stats.size < 0 || stats.size > 2 * 1024 * 1024 * 1024) {
      throw new Error('文件大小异常或超过 2 GB，请改用直接下载')
    }

    const pathHash = createHash('sha256').update(normalizedRemote).digest('hex').slice(0, 16)
    const cacheDir = await localDirectory(mediaCacheRootDir, checkName(liveSession.info.serverId), pathHash)
    const localPath = path.join(cacheDir, fileName)
    const metaPath = path.join(cacheDir, '.meta.json')
    const remoteMtimeMs = Math.round((stats.mtime || 0) * 1000)

    let reusedCache = false
    const existingLocal = await lstat(localPath).catch((err: NodeJS.ErrnoException) => {
      if (err.code !== 'ENOENT') throw err
      return undefined
    })
    if (existingLocal && (!existingLocal.isFile() || existingLocal.nlink !== 1)) {
      throw new Error('缓存路径包含符号链接或非独立文件，已停止打开')
    }
    if (existingLocal && existingLocal.size === stats.size && remoteMtimeMs > 0) {
      try {
        const metaStat = await lstat(metaPath)
        if (metaStat.isFile() && metaStat.nlink === 1) {
          const meta = JSON.parse(await readFile(metaPath, 'utf8')) as {
            remotePath?: string
            size?: number
            mtimeMs?: number
          }
          if (meta.remotePath === normalizedRemote && meta.size === stats.size && meta.mtimeMs === remoteMtimeMs) {
            reusedCache = true
          }
        }
      } catch {
        // Re-download when cache metadata is missing or unreadable.
      }
    }

    if (!reusedCache) {
      await sftp.downloadToExactPath(sessionId, normalizedRemote, localPath, stats.size)
      const metaTmp = path.join(cacheDir, `.meta-${randomUUID()}.tmp`)
      try {
        await writeFile(
          metaTmp,
          JSON.stringify({ remotePath: normalizedRemote, size: stats.size, mtimeMs: remoteMtimeMs }),
          { mode: 0o600 }
        )
        await rename(metaTmp, metaPath)
      } finally {
        await rm(metaTmp, { force: true })
      }
    }

    const used = dialogs.openWithSystem
      ? await dialogs.openWithSystem(localPath, 'file')
      : await openPathWithSystemApp(localPath, 'file')
    return { localPath, fileName, reusedCache, opener: used.command }
  }

  handle('media.openRemote', async ({ sessionId, remotePath }) => {
    const key = JSON.stringify([ssh.getSession(sessionId)?.info.serverId, normalizeRemotePath(remotePath)])
    const pending = openingMedia.get(key)
    if (pending) return pending
    const task = openRemoteMediaFile(sessionId, remotePath)
    openingMedia.set(key, task)
    try {
      return await task
    } finally {
      openingMedia.delete(key)
    }
  })

  // ---- Remote Double-Click Edit & Auto-Upload Sync ----
  handle('edit.openRemote', async ({ sessionId, remotePath, force }) =>
    editSync.openRemoteFile(sessionId, remotePath, force)
  )
  handle('edit.retryUpload', async ({ editId }) => ({
    editSession: await editSync.retryUpload(editId)
  }))
  handle('edit.reopenLocal', async ({ editId }) => editSync.reopenLocal(editId))
  handle('edit.saveLocalCopyTo', async ({ editId, destDir, pickFolder, requireExistingWritableDir }) => {
    let targetDir = destDir
    if (!targetDir && pickFolder) {
      const defaultDir = await suggestedManualDownloadDir()
      const picked = await dialogs.pickFolder({ title: '选择本地副本另存目录', defaultDir })
      if (picked.error || picked.fallbackRequired) {
        return {
          cancelled: false,
          needsManualPath: true,
          defaultDir,
          error: picked.error
        }
      }
      if (picked.cancelled || !picked.path) return { cancelled: true }
      targetDir = picked.path
    }
    if (!targetDir) {
      const settings = await store.getSettings()
      targetDir = defaultDownloadDirectory(settings.defaultDownloadDir)
    } else if (requireExistingWritableDir) {
      const check = await validateLocalPathInput(targetDir, 'dir', true)
      if (!check.ok) throw new Error(check.error || '本地目录不可用')
      targetDir = check.resolvedPath!
    }
    const savedPath = await editSync.saveLocalCopyTo(editId, targetDir)
    return { cancelled: false, savedPath }
  })
  handle('edit.close', async ({ editId, deleteCache }) => ({
    editSessions: await editSync.closeSession(editId, deleteCache)
  }))

  // ---- Commands ----
  orca.commands.register('ssh-manager.status', async () => {
    const sessions = ssh.listSessions()
    const connected = sessions.filter((s) => s.status === 'connected')
    const edits = editSync.listSessions()
    const forwards = ssh.portForwards.list().filter((f) => f.active)
    const lines = [
      `SSH 管理状态：${connected.length} 个活跃连接 / ${forwards.length} 条端口转发 / ${edits.length} 个活动编辑监听`
    ]
    for (const s of connected) {
      lines.push(`• ${s.serverName} (${s.username}@${s.host}:${s.port})`)
    }
    for (const e of edits) {
      lines.push(`• 编辑同步: ${e.fileName} → ${e.serverName}:${e.remotePath} [${e.status}]`)
    }
    const msg = lines.join('\n')
    try {
      await orca.host.call('notifications.show', { title: 'SSH 管理状态', body: msg })
    } catch {
      // ignore
    }
    return msg
  })

  orca.commands.register('ssh-manager.disconnectAll', async () => {
    const count = await ssh.disconnectAll()
    const msg = count > 0 ? `已断开 ${count} 个 SSH 会话` : '当前没有活跃的 SSH 会话'
    try {
      await orca.host.call('notifications.show', { title: 'SSH 管理', body: msg })
    } catch {
      // ignore
    }
    return msg
  })

  void ssh.updateStatusBar()

  return {
    store,
    ssh,
    sftp,
    editSync,
    async dispose() {
      await editSync.dispose()
      await ssh.dispose()
    }
  }
}
