import { randomUUID } from 'node:crypto'
import { constants, createWriteStream } from 'node:fs'
import { lstat, open, readdir, rename, rm } from 'node:fs/promises'
import { pipeline } from 'node:stream/promises'
import { checkName, localDirectory } from './local-files.ts'
import path from 'node:path'
import type { OrcaWorkerApi } from 'orca/worker'
import type { FileEntryWithStats, SFTPWrapper, Stats } from 'ssh2'
import {
  basenameRemotePath,
  formatOctalMode,
  formatPosixPermissions,
  joinRemotePath,
  normalizeRemotePath,
  toJson
} from '../shared/format.ts'
import type { SftpEntry, SftpListResult, TransferTask } from '../shared/types.ts'
import { classifySftpError, classifySftpUploadError } from './errors.ts'
import type { SshSessionManager } from './ssh-manager.ts'

const PROGRESS_THROTTLE_MS = 120
const MAX_TRANSFER_HISTORY = 100

interface TransferRuntimeRecord {
  task: TransferTask
  cancelled: boolean
  abortController: AbortController
  retrySpec:
    | { kind: 'uploadLocal'; localPath: string; remoteDir: string }
    | { kind: 'downloadRemote'; remotePath: string; isDirectory: boolean; localDestDir: string }
    | null
}

function entryTypeFromMode(mode: number): SftpEntry['type'] {
  const ft = mode & 0o170000
  if (ft === 0o040000) return 'directory'
  if (ft === 0o100000) return 'file'
  if (ft === 0o120000) return 'symlink'
  return 'other'
}

function parseLongnameOwnerGroup(longname?: string, uid = 0, gid = 0): { owner: string; group: string } {
  if (longname) {
    // Typical ls -l: drwxr-xr-x 2 root wheel 64 Dec 26 10:00 name
    const parts = longname.trim().split(/\s+/)
    if (parts.length >= 4) {
      return { owner: parts[2] || String(uid), group: parts[3] || String(gid) }
    }
  }
  return { owner: String(uid), group: String(gid) }
}

function sftpReaddir(sftp: SFTPWrapper, dirPath: string): Promise<FileEntryWithStats[]> {
  return new Promise((resolve, reject) => {
    sftp.readdir(dirPath, (err, list) => {
      if (err) reject(err)
      else resolve(list || [])
    })
  })
}

function sftpStat(sftp: SFTPWrapper, remotePath: string): Promise<Stats> {
  return new Promise((resolve, reject) => {
    sftp.stat(remotePath, (err, stats) => {
      if (err) reject(err)
      else resolve(stats)
    })
  })
}

function sftpLstat(sftp: SFTPWrapper, remotePath: string): Promise<Stats> {
  return new Promise((resolve, reject) => {
    sftp.lstat(remotePath, (err, stats) => {
      if (err) reject(err)
      else resolve(stats)
    })
  })
}

function sftpMkdir(sftp: SFTPWrapper, remotePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.mkdir(remotePath, (err) => {
      if (err) reject(err)
      else resolve()
    })
  })
}

function sftpUnlink(sftp: SFTPWrapper, remotePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.unlink(remotePath, (err) => {
      if (err) reject(err)
      else resolve()
    })
  })
}

function sftpRmdir(sftp: SFTPWrapper, remotePath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.rmdir(remotePath, (err) => {
      if (err) reject(err)
      else resolve()
    })
  })
}

function sftpRename(sftp: SFTPWrapper, oldPath: string, newPath: string): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.rename(oldPath, newPath, (err) => {
      if (err) reject(err)
      else resolve()
    })
  })
}

function sftpChmod(sftp: SFTPWrapper, remotePath: string, mode: number): Promise<void> {
  return new Promise((resolve, reject) => {
    sftp.chmod(remotePath, mode, (err) => {
      if (err) reject(err)
      else resolve()
    })
  })
}

export async function ensureRemoteDir(sftp: SFTPWrapper, remoteDir: string): Promise<void> {
  const normalized = normalizeRemotePath(remoteDir)
  if (normalized === '/') return
  let current = ''
  for (const part of normalized.split('/').filter(Boolean)) {
    current += '/' + part
    try {
      const st = await sftpStat(sftp, current)
      if (!st.isDirectory()) throw new Error(`路径 ${current} 已存在且不是目录`)
    } catch (err) {
      if (Number((err as { code?: number }).code) !== 2) throw err
      try {
        await sftpMkdir(sftp, current)
      } catch (mkdirErr) {
        const check = await sftpStat(sftp, current).catch(() => null)
        if (!check?.isDirectory()) throw mkdirErr
      }
    }
  }
}

// ssh2's createWriteStream(path) applies fchmod(0666) even to existing files.
// Opening the handle ourselves respects the existing mode and the server's umask.
async function writeRemote(
  sftp: SFTPWrapper, remotePath: string, source: Buffer | string, onBytes: (delta: number) => void,
  signal?: AbortSignal, mode = 0o600, exclusive = false
): Promise<void> {
  signal?.throwIfAborted()
  const input = typeof source === 'string'
    ? (await open(source, constants.O_RDONLY | (constants.O_NOFOLLOW || 0))).createReadStream()
    : undefined
  try {
    signal?.throwIfAborted()
    const handle = await new Promise<Buffer>((resolve, reject) => {
      const abort = () => reject(new Error('传输已取消'))
      signal?.addEventListener('abort', abort, { once: true })
      sftp.open(remotePath, exclusive ? 'wx' : 'w', mode, (err, fd) => {
        signal?.removeEventListener('abort', abort)
        if (err) reject(err)
        else if (signal?.aborted) sftp.close(fd, () => {})
        else resolve(fd)
      })
    })
    const ws = sftp.createWriteStream(remotePath, { handle })
    await new Promise<void>((resolve, reject) => {
      const abort = () => finish(new Error('传输已取消'))
      const finish = (err?: Error) => {
        signal?.removeEventListener('abort', abort)
        if (err) {
          ws.destroy()
          reject(err)
        } else resolve()
      }
      ws.on('error', finish)
      ws.once('close', () => finish())
      if (signal?.aborted) return abort()
      signal?.addEventListener('abort', abort, { once: true })
      if (input) {
        input.on('error', finish)
        input.on('data', chunk => onBytes(chunk.length))
        input.pipe(ws)
      } else ws.end(source)
    })
  } finally {
    input?.destroy()
  }
}

export async function streamDownloadFile(
  sftp: SFTPWrapper,
  remotePath: string,
  localPath: string,
  onBytes: (delta: number) => void,
  signal?: AbortSignal,
  expectedSize?: number
): Promise<void> {
  signal?.throwIfAborted()
  const existing = await lstat(localPath).catch(err => {
    if (err.code !== 'ENOENT') throw err
    return undefined
  })
  if (existing && !existing.isFile()) throw new Error('目标路径是链接或非普通文件，已拒绝覆盖')
  const tmp = path.join(path.dirname(localPath), '.ssh-' + randomUUID())
  let received = 0
  try {
    const rs = sftp.createReadStream(remotePath)
    rs.on('data', (chunk: Buffer) => {
      received += chunk.length
      if (expectedSize !== undefined && received > expectedSize) rs.destroy(new Error('下载时文件大小已变化'))
      else onBytes(chunk.length)
    })
    await pipeline(rs, createWriteStream(tmp, { flags: 'wx', mode: 0o600 }), { signal })
    if (expectedSize !== undefined && received !== expectedSize) throw new Error('下载不完整，原本地文件已保留')
    signal?.throwIfAborted()
    await rename(tmp, localPath)
  } finally {
    await rm(tmp, { force: true })
  }
}

type WalkError = TransferTask['failedFiles'][number]

async function walkLocalFolder(root: string, signal: AbortSignal) {
  const dirs: string[] = []
  const files: { localPath: string; relPath: string; size: number }[] = []
  const errors: WalkError[] = []
  const visit = async (dir: string) => {
    for (const name of await readdir(dir)) {
      if (signal.aborted) break
      const full = path.join(dir, name)
      try {
        checkName(name)
        const st = await lstat(full)
        const rel = path.relative(root, full).split(path.sep).join('/')
        if (st.isDirectory()) {
          dirs.push(rel)
          await visit(full)
        } else if (st.isFile()) files.push({ localPath: full, relPath: rel, size: st.size })
      } catch (err) {
        const { message, code } = classifySftpError(err, full)
        errors.push({ path: full, reason: message, code })
      }
    }
  }
  await visit(root)
  return { dirs, files, errors }
}

async function walkRemoteFolder(sftp: SFTPWrapper, root: string, signal: AbortSignal) {
  const dirs: string[] = []
  const files: { remotePath: string; relPath: string; size: number }[] = []
  const errors: WalkError[] = []
  const visit = async (dir: string, prefix: string, depth: number) => {
    if (depth > 256) throw new Error('目录嵌套超过 256 层')
    for (const { filename, attrs } of await sftpReaddir(sftp, dir)) {
      if (signal.aborted) break
      if (filename === '.' || filename === '..') continue
      const full = dir + '/' + filename
      try {
        const rel = prefix + checkName(filename)
        const type = entryTypeFromMode(attrs.mode)
        if (type === 'directory') {
          dirs.push(rel)
          await visit(full, rel + '/', depth + 1)
        } else if (type === 'file') {
          files.push({ remotePath: full, relPath: rel, size: attrs.size })
        } else if (type === 'symlink') {
          const st = await sftpStat(sftp, full)
          if (st.isFile()) files.push({ remotePath: full, relPath: rel, size: st.size })
        }
      } catch (err) {
        const { message, code } = classifySftpError(err, full)
        errors.push({ path: full, reason: message, code })
      }
    }
  }
  await visit(root, '', 0)
  return { dirs, files, errors }
}

export class SftpManager {
  private readonly transfers = new Map<string, TransferRuntimeRecord>()
  private readonly lastEmitTime = new Map<string, number>()

  constructor(
    private readonly orca: OrcaWorkerApi,
    private readonly ssh: SshSessionManager
  ) {}

  listTransfers(): TransferTask[] {
    return [...this.transfers.values()]
      .map((r) => ({ ...r.task, failedFiles: [...r.task.failedFiles] }))
      .sort((a, b) => b.startedAt - a.startedAt)
  }

  getTransfer(transferId: string): TransferTask | undefined {
    const rec = this.transfers.get(transferId)
    return rec ? { ...rec.task, failedFiles: [...rec.task.failedFiles] } : undefined
  }

  clearFinishedTransfers(): TransferTask[] {
    for (const [id, rec] of this.transfers.entries()) {
      if (rec.task.status !== 'running' && rec.task.status !== 'queued') {
        this.transfers.delete(id)
        this.lastEmitTime.delete(id)
      }
    }
    return this.listTransfers()
  }

  private emitTransfer(task: TransferTask, force = false): void {
    if (!this.transfers.has(task.transferId)) return
    const now = Date.now()
    const prev = this.lastEmitTime.get(task.transferId) ?? 0
    if (!force && now - prev < PROGRESS_THROTTLE_MS) return
    this.lastEmitTime.set(task.transferId, now)
    this.orca.panels.post(
      'transfer.updated',
      toJson({
        // Keep progress posts below the host limit when a whole subtree fails.
        task: { ...task, failedFiles: task.failedFiles.slice(0, 10) }
      })
    )
  }

  private pruneHistory(): void {
    if (this.transfers.size <= MAX_TRANSFER_HISTORY) return
    const finished = [...this.transfers.values()]
      .filter((r) => r.task.status !== 'running' && r.task.status !== 'queued')
      .sort((a, b) => a.task.startedAt - b.task.startedAt)
    while (this.transfers.size > MAX_TRANSFER_HISTORY && finished.length > 0) {
      const oldest = finished.shift()!
      this.transfers.delete(oldest.task.transferId)
      this.lastEmitTime.delete(oldest.task.transferId)
    }
  }

  async listDirectory(sessionId: string, dirPath?: string, showHidden = false): Promise<SftpListResult> {
    const session = this.ssh.getSession(sessionId)
    if (!session) throw new Error('SSH 会话不存在')
    const sftp = await this.ssh.getSftp(sessionId)

    const targetDir = normalizeRemotePath(dirPath || session.info.cwd || session.info.homeDir || '/')
    let rawEntries: FileEntryWithStats[]
    try {
      rawEntries = await sftpReaddir(sftp, targetDir)
    } catch (err) {
      throw new Error(classifySftpError(err, targetDir).message)
    }

    const entries: SftpEntry[] = []
    for (const item of rawEntries) {
      if (item.filename === '.' || item.filename === '..') continue
      checkName(item.filename)
      const isHidden = item.filename.startsWith('.')
      if (!showHidden && isHidden) continue

      const fullPath = joinRemotePath(targetDir, item.filename)
      const mode = item.attrs.mode
      const type = entryTypeFromMode(mode)
      let linkTargetType: SftpEntry['linkTargetType']

      if (type === 'symlink') {
        try {
          const targetStat = await sftpStat(sftp, fullPath)
          if (targetStat.isDirectory()) linkTargetType = 'directory'
          else if (targetStat.isFile()) linkTargetType = 'file'
          else linkTargetType = 'other'
        } catch {
          linkTargetType = 'broken'
        }
      }

      const { owner, group } = parseLongnameOwnerGroup(item.longname, item.attrs.uid, item.attrs.gid)
      entries.push({
        name: item.filename,
        path: fullPath,
        type,
        linkTargetType,
        size: item.attrs.size,
        mode,
        permissions: formatPosixPermissions(mode, type),
        octalMode: formatOctalMode(mode),
        uid: item.attrs.uid,
        gid: item.attrs.gid,
        owner,
        group,
        mtime: item.attrs.mtime * 1000,
        atime: item.attrs.atime * 1000,
        isHidden
      })
    }

    entries.sort((a, b) => {
      const aDir = a.type === 'directory' || a.linkTargetType === 'directory'
      const bDir = b.type === 'directory' || b.linkTargetType === 'directory'
      if (aDir !== bDir) return aDir ? -1 : 1
      return a.name.localeCompare(b.name)
    })

    session.info.cwd = targetDir
    return { sessionId, cwd: targetDir, entries }
  }

  async statEntry(sessionId: string, remotePath: string): Promise<{ stats: Stats; isSymlink: boolean }> {
    const sftp = await this.ssh.getSftp(sessionId)
    const normalized = normalizeRemotePath(remotePath)
    let isSymlink = false
    try {
      const l = await sftpLstat(sftp, normalized)
      isSymlink = l.isSymbolicLink()
    } catch {
      // ignore lstat failure and let stat report
    }
    const stats = await sftpStat(sftp, normalized)
    return { stats, isSymlink }
  }

  async mkdir(sessionId: string, remotePath: string): Promise<string> {
    const sftp = await this.ssh.getSftp(sessionId)
    const normalized = normalizeRemotePath(remotePath)
    try {
      await sftpMkdir(sftp, normalized)
      return normalized
    } catch (err) {
      throw new Error(classifySftpError(err, normalized).message)
    }
  }

  async createFile(sessionId: string, remotePath: string, content = ''): Promise<string> {
    const sftp = await this.ssh.getSftp(sessionId)
    const normalized = normalizeRemotePath(remotePath)
    try {
      await writeRemote(sftp, normalized, Buffer.from(content), () => {}, undefined, 0o600, true)
      return normalized
    } catch (err) {
      throw new Error(classifySftpUploadError(err, normalized).message)
    }
  }

  async rename(sessionId: string, oldPath: string, newPath: string): Promise<void> {
    const sftp = await this.ssh.getSftp(sessionId)
    const from = normalizeRemotePath(oldPath)
    const to = normalizeRemotePath(newPath)
    try {
      await sftpRename(sftp, from, to)
    } catch (err) {
      throw new Error(classifySftpError(err, from).message)
    }
  }

  async chmod(sessionId: string, remotePath: string, mode: number): Promise<void> {
    if (!Number.isInteger(mode) || mode < 0 || mode > 0o7777) throw new Error('权限值无效')
    const sftp = await this.ssh.getSftp(sessionId)
    const normalized = normalizeRemotePath(remotePath)
    try {
      await sftpChmod(sftp, normalized, mode)
    } catch (err) {
      throw new Error(classifySftpError(err, normalized).message)
    }
  }

  private async deleteRecursive(sftp: SFTPWrapper, targetPath: string, depth = 0): Promise<void> {
    if (depth > 256) throw new Error('目录嵌套超过 256 层')
    const items = await sftpReaddir(sftp, targetPath)
    for (const item of items) {
      if (item.filename === '.' || item.filename === '..') continue
      const child = joinRemotePath(targetPath, checkName(item.filename))
      const type = entryTypeFromMode(item.attrs.mode)
      if (type === 'directory') {
        if (!(await sftpLstat(sftp, child)).isDirectory()) throw new Error('目录类型已变化，已取消删除')
        await this.deleteRecursive(sftp, child, depth + 1)
      } else {
        await sftpUnlink(sftp, child)
      }
    }
    await sftpRmdir(sftp, targetPath)
  }

  async delete(sessionId: string, remotePath: string, isDirectory: boolean): Promise<void> {
    const sftp = await this.ssh.getSftp(sessionId)
    const normalized = normalizeRemotePath(remotePath)
    if (normalized === '/') {
      throw new Error('安全保护：禁止删除根目录 /')
    }
    try {
      if (isDirectory && (await sftpLstat(sftp, normalized)).isDirectory()) {
        await this.deleteRecursive(sftp, normalized)
      } else {
        await sftpUnlink(sftp, normalized)
      }
    } catch (err) {
      throw new Error(classifySftpError(err, normalized).message)
    }
  }

  async uploadLocalPaths(sessionId: string, remoteDir: string, localPaths: string[]): Promise<TransferTask[]> {
    const session = this.ssh.getSession(sessionId)
    if (!session) throw new Error('SSH 会话不存在')
    const sftp = await this.ssh.getSftp(sessionId)
    const normalizedRemoteDir = normalizeRemotePath(remoteDir)

    const createdTasks: TransferTask[] = []

    for (const localPath of localPaths) {
      if (this.ssh.getSession(sessionId) !== session || session.info.status !== 'connected') break
      let statError: unknown
      const st = await lstat(localPath).catch(err => { statError = err; return null })
      const isDir = st?.isDirectory() ?? false
      const baseName = path.basename(localPath)
      const targetRemote = joinRemotePath(normalizedRemoteDir, baseName)
      const transferId = `tr_${randomUUID().slice(0, 8)}`
      const abortController = new AbortController()

      const task: TransferTask = {
        transferId,
        sessionId,
        serverId: session.info.serverId,
        serverName: session.info.serverName,
        direction: 'upload',
        kind: isDir ? 'folder' : 'file',
        name: baseName,
        localPath,
        remotePath: targetRemote,
        status: 'running',
        totalBytes: isDir ? 0 : st?.size ?? 0,
        transferredBytes: 0,
        totalFiles: isDir ? 0 : 1,
        completedFiles: 0,
        failedFiles: [],
        startedAt: Date.now()
      }

      const rec: TransferRuntimeRecord = {
        task,
        cancelled: false,
        abortController,
        retrySpec: { kind: 'uploadLocal', localPath, remoteDir: normalizedRemoteDir }
      }
      this.transfers.set(transferId, rec)
      this.pruneHistory()
      this.emitTransfer(task, true)

      try {
        if (!st) throw statError
        checkName(baseName)
        if (!isDir && !st.isFile()) throw new Error('仅支持上传普通文件和目录')
        if (!isDir) {
          await writeRemote(
            sftp,
            targetRemote,
            localPath,
            (delta) => {
              task.transferredBytes += delta
              this.emitTransfer(task)
            },
            abortController.signal
          )
          task.completedFiles = 1
          task.transferredBytes = Math.max(task.transferredBytes, st.size)
          task.status = 'completed'
        } else {
          const walked = await walkLocalFolder(localPath, abortController.signal)
          task.failedFiles = walked.errors
          abortController.signal.throwIfAborted()
          task.totalFiles = walked.files.length
          task.totalBytes = walked.files.reduce((sum, f) => sum + f.size, 0)
          this.emitTransfer(task, true)

          await ensureRemoteDir(sftp, targetRemote)
          for (const relDir of walked.dirs) {
            if (rec.cancelled) break
            const rDir = joinRemotePath(targetRemote, relDir)
            try {
              await ensureRemoteDir(sftp, rDir)
            } catch (err) {
              const classified = classifySftpUploadError(err, rDir)
              task.failedFiles.push({ path: rDir, reason: classified.message, code: classified.code })
            }
          }

          for (const file of walked.files) {
            if (rec.cancelled) break
            const rFile = joinRemotePath(targetRemote, file.relPath)
            try {
              await ensureRemoteDir(sftp, path.posix.dirname(rFile))
              await writeRemote(
                sftp,
                rFile,
                file.localPath,
                (delta) => {
                  task.transferredBytes += delta
                  this.emitTransfer(task)
                },
                abortController.signal
              )
              task.completedFiles++
              this.emitTransfer(task)
            } catch (err) {
              if (rec.cancelled) break
              const classified = classifySftpUploadError(err, rFile)
              task.failedFiles.push({ path: rFile, reason: classified.message, code: classified.code })
              this.emitTransfer(task, true)
            }
          }

          if (rec.cancelled) {
            task.status = 'cancelled'
          } else if (task.failedFiles.length > 0) {
            task.status = task.completedFiles > 0 ? 'partial_error' : 'failed'
            task.error = `${task.failedFiles.length} 个文件上传失败（${task.failedFiles[0].reason}）`
          } else {
            task.status = 'completed'
          }
        }
      } catch (err) {
        if (rec.cancelled) {
          task.status = 'cancelled'
          task.error = '传输已取消'
        } else {
          const classified = classifySftpUploadError(err, targetRemote)
          task.status = 'failed'
          task.error = classified.message
          task.failedFiles.push({ path: targetRemote, reason: classified.message, code: classified.code })
        }
      }

      task.finishedAt = Date.now()
      this.emitTransfer(task, true)
      createdTasks.push({ ...task, failedFiles: [...task.failedFiles] })
    }

    return createdTasks
  }

  async uploadInlineFiles(
    sessionId: string,
    remoteDir: string,
    files: { relativePath: string; contentBase64: string }[]
  ): Promise<TransferTask> {
    const session = this.ssh.getSession(sessionId)
    if (!session) throw new Error('SSH 会话不存在')
    const sftp = await this.ssh.getSftp(sessionId)
    const normalizedRemoteDir = normalizeRemotePath(remoteDir)
    if (files.length === 0) throw new Error('未选择上传文件')

    const buffers = files.map((f) => ({
      relativePath: f.relativePath.split('/').map(checkName).join('/'),
      buf: Buffer.from(f.contentBase64, 'base64')
    }))

    const transferId = `tr_${randomUUID().slice(0, 8)}`
    const abortController = new AbortController()
    const isFolder = buffers.length > 1 || buffers.some((b) => b.relativePath.includes('/'))
    const task: TransferTask = {
      transferId,
      sessionId,
      serverId: session.info.serverId,
      serverName: session.info.serverName,
      direction: 'upload',
      kind: isFolder ? 'folder' : 'file',
      name: buffers.length === 1 ? buffers[0].relativePath : `${buffers.length} 个文件`,
      localPath: '(浏览器拖拽/选择)',
      remotePath: normalizedRemoteDir,
      status: 'running',
      totalBytes: buffers.reduce((s, b) => s + b.buf.length, 0),
      transferredBytes: 0,
      totalFiles: buffers.length,
      completedFiles: 0,
      failedFiles: [],
      startedAt: Date.now()
    }

    const rec: TransferRuntimeRecord = { task, cancelled: false, abortController, retrySpec: null }
    this.transfers.set(transferId, rec)
    this.pruneHistory()
    this.emitTransfer(task, true)

    for (const item of buffers) {
      if (rec.cancelled) break
      const targetRemote = joinRemotePath(normalizedRemoteDir, item.relativePath)
      try {
        await ensureRemoteDir(sftp, path.posix.dirname(targetRemote))
        await writeRemote(sftp, targetRemote, item.buf, () => {}, abortController.signal)
        task.transferredBytes += item.buf.length
        task.completedFiles++
        this.emitTransfer(task)
      } catch (err) {
        const classified = classifySftpUploadError(err, targetRemote)
        task.failedFiles.push({ path: targetRemote, reason: classified.message, code: classified.code })
        this.emitTransfer(task, true)
      }
    }

    if (rec.cancelled) {
      task.status = 'cancelled'
    } else if (task.failedFiles.length > 0) {
      task.status = task.completedFiles > 0 ? 'partial_error' : 'failed'
      task.error = `${task.failedFiles.length} 个文件上传失败（${task.failedFiles[0].reason}）`
    } else {
      task.status = 'completed'
    }
    task.finishedAt = Date.now()
    this.emitTransfer(task, true)
    return { ...task, failedFiles: [...task.failedFiles] }
  }

  async downloadToLocal(
    sessionId: string,
    remotePath: string,
    isDirectory: boolean,
    localDestDir: string
  ): Promise<TransferTask> {
    const session = this.ssh.getSession(sessionId)
    if (!session) throw new Error('SSH 会话不存在')
    const sftp = await this.ssh.getSftp(sessionId)

    const normalizedRemote = normalizeRemotePath(remotePath)
    const baseName = basenameRemotePath(normalizedRemote)
    if (!baseName || baseName === '/') {
      throw new Error('不能直接下载根目录 /')
    }

    checkName(baseName)
    const localTarget = path.join(localDestDir, baseName)
    const transferId = `tr_${randomUUID().slice(0, 8)}`
    const abortController = new AbortController()

    const task: TransferTask = {
      transferId,
      sessionId,
      serverId: session.info.serverId,
      serverName: session.info.serverName,
      direction: 'download',
      kind: isDirectory ? 'folder' : 'file',
      name: baseName,
      localPath: localTarget,
      remotePath: normalizedRemote,
      status: 'running',
      totalBytes: 0,
      transferredBytes: 0,
      totalFiles: isDirectory ? 0 : 1,
      completedFiles: 0,
      failedFiles: [],
      startedAt: Date.now()
    }

    const rec: TransferRuntimeRecord = {
      task,
      cancelled: false,
      abortController,
      retrySpec: { kind: 'downloadRemote', remotePath: normalizedRemote, isDirectory, localDestDir }
    }
    this.transfers.set(transferId, rec)
    this.pruneHistory()
    this.emitTransfer(task, true)

    try {
      await localDirectory(localDestDir)
      if (!isDirectory) {
        const st = await sftpStat(sftp, normalizedRemote)
        if (!st.isFile()) throw new Error('仅支持下载普通文件')
        task.totalBytes = st.size
        this.emitTransfer(task, true)
        await streamDownloadFile(
          sftp,
          normalizedRemote,
          localTarget,
          (delta) => {
            task.transferredBytes += delta
            this.emitTransfer(task)
          },
          abortController.signal, st.size
        )
        task.completedFiles = 1
        task.transferredBytes = Math.max(task.transferredBytes, st.size)
        task.status = 'completed'
      } else {
        await localDirectory(localDestDir, baseName)
        const walked = await walkRemoteFolder(sftp, normalizedRemote, abortController.signal)
        task.totalFiles = walked.files.length
        task.totalBytes = walked.files.reduce((sum, f) => sum + f.size, 0)
        task.failedFiles = walked.errors
        this.emitTransfer(task, true)

        for (const relDir of walked.dirs) {
          if (rec.cancelled) break
          try {
            await localDirectory(localDestDir, baseName, ...relDir.split('/'))
          } catch (err) {
            const { code, message } = classifySftpError(err, relDir)
            task.failedFiles.push({ path: relDir, code, reason: message })
          }
        }

        for (const file of walked.files) {
          if (rec.cancelled) break
          const destFile = path.join(localTarget, ...file.relPath.split('/'))
          try {
            await localDirectory(localDestDir, baseName, ...file.relPath.split('/').slice(0, -1))
            await streamDownloadFile(
              sftp,
              file.remotePath,
              destFile,
              (delta) => {
                task.transferredBytes += delta
                this.emitTransfer(task)
              },
              abortController.signal, file.size
            )
            task.completedFiles++
            this.emitTransfer(task)
          } catch (err) {
            if (rec.cancelled) break
            const classified = classifySftpError(err, file.remotePath)
            task.failedFiles.push({ path: file.remotePath, reason: classified.message, code: classified.code })
            this.emitTransfer(task, true)
          }
        }

        if (rec.cancelled) {
          task.status = 'cancelled'
        } else if (task.failedFiles.length > 0) {
          task.status = task.completedFiles > 0 ? 'partial_error' : 'failed'
          task.error = `${task.failedFiles.length} 个文件下载失败（${task.failedFiles[0].reason}）`
        } else {
          task.status = 'completed'
        }
      }
    } catch (err) {
      if (rec.cancelled) {
        task.status = 'cancelled'
        task.error = '传输已取消'
      } else {
        const classified = classifySftpError(err, normalizedRemote)
        task.status = 'failed'
        task.error = classified.message
        task.failedFiles.push({ path: normalizedRemote, reason: classified.message, code: classified.code })
      }
    }

    task.finishedAt = Date.now()
    this.emitTransfer(task, true)
    return { ...task, failedFiles: [...task.failedFiles] }
  }

  cancelTransfer(transferId: string): boolean {
    const rec = this.transfers.get(transferId)
    if (!rec || rec.task.status !== 'running') return false
    rec.cancelled = true
    rec.abortController.abort()
    rec.task.status = 'cancelled'
    rec.task.error = '传输已取消'
    rec.task.finishedAt = Date.now()
    this.emitTransfer(rec.task, true)
    return true
  }

  async retryTransfer(transferId: string): Promise<TransferTask> {
    const rec = this.transfers.get(transferId)
    if (!rec || !rec.retrySpec) {
      throw new Error('该传输任务不支持重试')
    }
    if (rec.task.status === 'running') throw new Error('传输仍在进行中')
    if (rec.retrySpec.kind === 'uploadLocal') {
      const [task] = await this.uploadLocalPaths(rec.task.sessionId, rec.retrySpec.remoteDir, [rec.retrySpec.localPath])
      return task
    }
    return this.downloadToLocal(
      rec.task.sessionId,
      rec.retrySpec.remotePath,
      rec.retrySpec.isDirectory,
      rec.retrySpec.localDestDir
    )
  }

  async writeFileBuffer(sessionId: string, remotePath: string, data: Buffer, mode?: number): Promise<void> {
    const sftp = await this.ssh.getSftp(sessionId)
    const normalized = normalizeRemotePath(remotePath)
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(), 120_000)
    try {
      await writeRemote(sftp, normalized, data, () => {}, timeout.signal, mode === undefined ? 0o600 : mode & 0o777)
    } catch (err) {
      if (timeout.signal.aborted) throw Object.assign(new Error('回传超时'), { code: 'ETIMEDOUT' })
      throw err
    } finally {
      clearTimeout(timer)
    }
  }

  async downloadToExactPath(sessionId: string, remotePath: string, localFilePath: string, size: number): Promise<void> {
    const sftp = await this.ssh.getSftp(sessionId)
    await streamDownloadFile(sftp, normalizeRemotePath(remotePath), localFilePath, () => {}, undefined, size)
  }

  cancelSession(sessionId: string): void {
    for (const { task } of this.transfers.values()) {
      if (task.sessionId === sessionId) this.cancelTransfer(task.transferId)
    }
  }
}
