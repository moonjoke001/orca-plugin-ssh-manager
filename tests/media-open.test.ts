import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { isSystemOpenMediaFile } from '../src/shared/format.ts'
import { registerWorkerHandlers, type WorkerRuntime } from '../src/worker/handlers.ts'
import {
  buildSystemOpenCommand,
  openPathWithSystemApp,
  type LinuxDisplayProbeDeps
} from '../src/worker/local-dialogs.ts'
import { MockSshServer } from './mock-ssh-server.ts'

function makeProbeDeps(): LinuxDisplayProbeDeps {
  const files: Record<string, { dir?: boolean; socket?: boolean; uid?: number }> = {
    '/run/user/1000': { dir: true },
    '/run/user/1000/wayland-1': { socket: true },
    '/run/user/1000/wayland-1.lock': {},
    '/tmp/.X11-unix/X0': { socket: true },
    '/tmp/.X11-unix/X1': { socket: true }
  }
  return {
    platform: 'linux',
    uid: 1000,
    readdir(dirPath) {
      const prefix = dirPath.endsWith('/') ? dirPath : dirPath + '/'
      return Object.keys(files)
        .filter((p) => p.startsWith(prefix))
        .map((p) => p.slice(prefix.length))
        .filter((name) => name && !name.includes('/'))
    },
    lstat(targetPath) {
      const item = files[targetPath]
      if (!item) {
        const err = new Error('ENOENT') as NodeJS.ErrnoException
        err.code = 'ENOENT'
        throw err
      }
      return {
        isDirectory: () => Boolean(item.dir),
        isSocket: () => Boolean(item.socket),
        uid: item.uid ?? 1000
      }
    },
    exists: (targetPath) => Boolean(files[targetPath])
  }
}

test('媒体扩展名识别（大小写不敏感，排除普通文本与未知二进制）', () => {
  for (const name of [
    'history_bio_reel_v2.mp4',
    'CLIP.MOV',
    'movie.mkv',
    'demo.WebM',
    'old.AVI',
    'ios.m4v',
    'song.mp3',
    'voice.WAV',
    'podcast.m4a',
    'sfx.ogg',
    'lossless.flac',
    'shot.png',
    'photo.JPG',
    'avatar.jpeg',
    'banner.webp',
    'loop.gif',
    'report.PDF',
    '/remote/dir/video.MP4'
  ]) {
    assert.equal(isSystemOpenMediaFile(name), true, `expected media: ${name}`)
  }

  for (const name of ['app.conf', 'readme.md', 'script.sh', 'video.mp4.bak', 'archive.zip', 'data.bin', 'mp4']) {
    assert.equal(isSystemOpenMediaFile(name), false, `expected non-media: ${name}`)
  }
})

test('openPathWithSystemApp：参数数组防注入、Linux 注入 WAYLAND_DISPLAY 避开 X0、校验不存在与软链', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orca-media-open-'))
  const nastyFile = path.join(dir, 'a; touch pwned $(id) `uname`.mp4')
  const link = path.join(dir, 'link.mp4')
  try {
    writeFileSync(nastyFile, 'video-bytes')
    symlinkSync(nastyFile, link)

    assert.deepEqual(buildSystemOpenCommand(nastyFile, 'linux'), { command: 'xdg-open', args: [nastyFile] })
    assert.deepEqual(buildSystemOpenCommand(nastyFile, 'darwin'), { command: '/usr/bin/open', args: [nastyFile] })
    assert.deepEqual(buildSystemOpenCommand(nastyFile, 'win32'), { command: 'explorer.exe', args: [nastyFile] })

    const calls: { command: string; args: string[]; wayland?: string; display?: string; runtime?: string }[] = []
    await openPathWithSystemApp(nastyFile, 'file', {
      platform: 'linux',
      env: { HOME: '/home/u', XDG_RUNTIME_DIR: '/run/user/1000' },
      probeDeps: makeProbeDeps(),
      async spawn(command, args, env) {
        calls.push({
          command,
          args,
          wayland: env.WAYLAND_DISPLAY,
          display: env.DISPLAY,
          runtime: env.XDG_RUNTIME_DIR
        })
      }
    })
    assert.deepEqual(calls, [
      {
        command: 'xdg-open',
        args: [nastyFile],
        wayland: 'wayland-1',
        display: undefined,
        runtime: '/run/user/1000'
      }
    ])

    await assert.rejects(openPathWithSystemApp(path.join(dir, 'missing.mp4'), 'file'), /不存在/)
    await assert.rejects(openPathWithSystemApp(link, 'file'), /符号链接/)
    await assert.rejects(openPathWithSystemApp('relative/file.mp4', 'file'), /绝对路径/)
    await assert.rejects(openPathWithSystemApp(dir, 'file'), /普通文件/)
    await assert.rejects(openPathWithSystemApp(nastyFile, 'folder'), /目录/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('media.openRemote 缓存复用不挂编辑监听，transfer.openLocal 校验完成下载并支持打开文件/目录与缺失提示', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orca-media-worker-'))
  const cacheRoot = path.join(dir, 'media-cache')
  const downloadDir = path.join(dir, 'downloads')
  const server = new MockSshServer({ users: { dev: { password: 'pw' } } })
  const port = await server.start()
  server.writeRemoteFile('videos/history_bio_reel_v2.mp4', Buffer.from('mp4-v1-bytes'))
  server.writeRemoteFile('notes/hello.txt', 'plain text')

  const opened: { localPath: string; kind?: string }[] = []
  const host = mockHost({ results: { 'statusBar.update': { ok: true }, 'notifications.show': { delivered: true } } })
  let rt!: WorkerRuntime
  const worker = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        rt = registerWorkerHandlers(orca, {
          sshOptions: { autoAcceptHostKeyInTests: true },
          mediaCacheRootDir: cacheRoot,
          editSyncOptions: { cacheRootDir: path.join(dir, 'edit-cache'), debounceMs: 20, pollIntervalMs: 60 },
          dialogs: {
            async pickFiles() { return { cancelled: true, paths: [] } },
            async pickFolder() { return { cancelled: true } },
            async openInEditor() { return { editorUsed: 'mock' } },
            async openWithSystem(localPath, kind) {
              if (!existsSync(localPath)) throw new Error(`本地文件或目录不存在：${localPath}`)
              opened.push({ localPath, kind })
              return { command: 'xdg-open', resolvedPath: localPath }
            }
          }
        })
      },
      async deactivate() {
        await rt.dispose()
      }
    },
    { host }
  )

  try {
    const { server: saved } = await worker.request('server.save', {
      name: 'media-srv',
      host: '127.0.0.1',
      port,
      username: 'dev',
      authType: 'password',
      password: 'pw'
    })
    const { session } = await worker.request('session.connect', { serverId: saved.id })

    // 1. First open downloads to isolated media cache and does NOT start edit-sync watcher.
    const first = await worker.request('media.openRemote', {
      sessionId: session.sessionId,
      remotePath: '/videos/history_bio_reel_v2.mp4'
    })
    assert.equal(first.reusedCache, false)
    assert.equal(first.opener, 'xdg-open')
    assert.equal(readFileSync(first.localPath!, 'utf8'), 'mp4-v1-bytes')
    assert.equal(rt.editSync.listSessions().length, 0)
    assert.equal(opened.length, 1)
    assert.equal(opened[0].kind, 'file')

    // 2. Second open with same size & mtime reuses cache without re-downloading.
    const second = await worker.request('media.openRemote', {
      sessionId: session.sessionId,
      remotePath: '/videos/history_bio_reel_v2.mp4'
    })
    assert.equal(second.reusedCache, true)
    assert.equal(second.localPath, first.localPath)
    assert.equal(rt.editSync.listSessions().length, 0)

    // 3. Reject non-media extension via media.openRemote.
    await assert.rejects(
      worker.request('media.openRemote', { sessionId: session.sessionId, remotePath: '/notes/hello.txt' }),
      /不支持/
    )

    // 4. Download queue completed item opens file and parent dir; deleted file throws clear Chinese error.
    const dl = await worker.request('sftp.downloadToLocal', {
      sessionId: session.sessionId,
      remotePath: '/videos/history_bio_reel_v2.mp4',
      isDirectory: false,
      localDestDir: downloadDir
    })
    assert.equal(dl.task?.status, 'completed')
    const transferId = dl.task!.transferId

    const openFileRes = await worker.request('transfer.openLocal', { transferId, revealInFolder: false })
    assert.equal(openFileRes.openedPath, dl.task!.localPath)
    const openDirRes = await worker.request('transfer.openLocal', { transferId, revealInFolder: true })
    assert.equal(openDirRes.openedPath, downloadDir)

    unlinkSync(dl.task!.localPath)
    await assert.rejects(
      worker.request('transfer.openLocal', { transferId, revealInFolder: false }),
      /不存在/
    )

    // 5. Upload task cannot be opened as completed download.
    const localNote = path.join(dir, 'up.txt')
    writeFileSync(localNote, 'hi')
    const { tasks } = await worker.request('sftp.uploadLocalPaths', {
      sessionId: session.sessionId,
      remoteDir: '/notes',
      localPaths: [localNote]
    })
    await assert.rejects(
      worker.request('transfer.openLocal', { transferId: tasks[0].transferId }),
      /仅下载任务/
    )
  } finally {
    await worker.deactivate()
    await server.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
