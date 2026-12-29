import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { mockHost, mountWorker, test } from 'orca/testing'
import type { OrcaWorkerApi } from 'orca/worker'
import { registerWorkerHandlers, type WorkerRuntime } from '../src/worker/handlers.ts'
import {
  buildLinuxGuiEnvCandidates,
  isDialogDisplayOrUnavailableError,
  runLinuxNativePicker,
  validateLocalPathInput,
  type LinuxDisplayProbeDeps
} from '../src/worker/local-dialogs.ts'
import { parentLocalDir, saveEditCopy } from '../src/panel/rpc.ts'
import { MockSshServer } from './mock-ssh-server.ts'

function makeProbeDeps(files: Record<string, { dir?: boolean; socket?: boolean; uid?: number }>, uid = 1000): LinuxDisplayProbeDeps {
  return {
    platform: 'linux',
    uid,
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
        uid: item.uid ?? uid
      }
    },
    exists: (targetPath) => Boolean(files[targetPath])
  }
}

test('Linux GUI 探测：缺失 DISPLAY/WAYLAND_DISPLAY 时优先探测直属 wayland socket，忽略嵌套 headless 目录与 X1_ 别名', () => {
  const probe = makeProbeDeps({
    '/run/user/1000': { dir: true },
    '/run/user/1000/wayland-1': { socket: true },
    '/run/user/1000/wayland-1.lock': {},
    '/run/user/1000/orca-headless-x11/wayland-9': { socket: true },
    '/tmp/.X11-unix/X0': { socket: true },
    '/tmp/.X11-unix/X1': { socket: true },
    '/tmp/.X11-unix/X1_': { socket: true },
    '/tmp/.X11-unix/X2': { socket: true, uid: 9999 }
  })

  const probed = buildLinuxGuiEnvCandidates({ HOME: '/home/u' }, probe)
  assert.deepEqual(
    probed.map((c) => [c.source, c.env.XDG_RUNTIME_DIR, c.env.WAYLAND_DISPLAY, c.env.DISPLAY]),
    [
      ['probed-wayland', '/run/user/1000', 'wayland-1', undefined],
      ['probed-x11', '/run/user/1000', undefined, ':0'],
      ['probed-x11', '/run/user/1000', undefined, ':1']
    ]
  )

  // Explicit DISPLAY/WAYLAND_DISPLAY must be preserved untouched without probing.
  const explicit = buildLinuxGuiEnvCandidates({ DISPLAY: ':9' }, probe)
  assert.equal(explicit.length, 1)
  assert.equal(explicit[0].source, 'current')
  assert.equal(explicit[0].env.DISPLAY, ':9')
  assert.equal(explicit[0].env.WAYLAND_DISPLAY, undefined)
})

test('runLinuxNativePicker：探测补齐 wayland-1 后成功；DISPLAY 为空且 zenity/kdialog 均失败时走 fallbackRequired 无未捕获异常', async () => {
  const probe = makeProbeDeps({
    '/run/user/1000': { dir: true },
    '/run/user/1000/wayland-1': { socket: true },
    '/run/user/1000/wayland-1.lock': {}
  })

  const calls: { cmd: string; wayland?: string; display?: string }[] = []
  const okRes = await runLinuxNativePicker({
    kind: 'folder',
    title: '选择目录',
    env: { XDG_RUNTIME_DIR: '/run/user/1000' },
    probeDeps: probe,
    async execFile(cmd, _args, opts) {
      calls.push({ cmd, wayland: opts.env.WAYLAND_DISPLAY, display: opts.env.DISPLAY })
      return { stdout: '/tmp/picked\n' }
    }
  })
  assert.deepEqual(okRes, { cancelled: false, paths: ['/tmp/picked'] })
  assert.deepEqual(calls, [{ cmd: 'zenity', wayland: 'wayland-1', display: undefined }])

  // DISPLAY empty + zenity fails with Failed to open display + kdialog ENOENT -> fallbackRequired
  const fallbackRes = await runLinuxNativePicker({
    kind: 'folder',
    title: '选择目录',
    env: {},
    probeDeps: makeProbeDeps({}),
    async execFile(cmd) {
      if (cmd === 'zenity') {
        const err = new Error('Command failed: zenity --file-selection --directory') as Error & {
          code: number
          stderr: string
        }
        err.code = 1
        err.stderr = '(zenity:123): Gtk-WARNING **: Failed to open display'
        throw err
      }
      const err = new Error('spawn kdialog ENOENT') as NodeJS.ErrnoException
      err.code = 'ENOENT'
      throw err
    }
  })
  assert.equal(fallbackRes.cancelled, true)
  assert.equal(fallbackRes.fallbackRequired, true)
  assert.match(fallbackRes.error || '', /zenity|display/i)

  // zenity ENOENT -> kdialog succeeds
  const kdRes = await runLinuxNativePicker({
    kind: 'folder',
    title: '选择目录',
    env: { DISPLAY: ':1' },
    async execFile(cmd) {
      if (cmd === 'zenity') {
        const err = new Error('spawn zenity ENOENT') as NodeJS.ErrnoException
        err.code = 'ENOENT'
        throw err
      }
      return { stdout: '/tmp/from-kdialog\n' }
    }
  })
  assert.deepEqual(kdRes, { cancelled: false, paths: ['/tmp/from-kdialog'] })

  // User cancel (code 1, empty stderr) -> cancelled without fallbackRequired or kdialog
  const cancelCalls: string[] = []
  const cancelRes = await runLinuxNativePicker({
    kind: 'folder',
    title: '选择目录',
    env: { DISPLAY: ':1' },
    async execFile(cmd) {
      cancelCalls.push(cmd)
      const err = new Error('Command failed: zenity') as Error & { code: number; stderr: string }
      err.code = 1
      err.stderr = ''
      throw err
    }
  })
  assert.deepEqual(cancelRes, { cancelled: true, paths: [] })
  assert.deepEqual(cancelCalls, ['zenity'])
  assert.equal(isDialogDisplayOrUnavailableError({ code: 1, stderr: '', message: 'Command failed' }), false)
  assert.equal(
    isDialogDisplayOrUnavailableError({ code: 1, stderr: 'Gtk-WARNING **: Failed to open display', message: '' }),
    true
  )
})

test('validateLocalPathInput：校验目录存在、非软链、可写及绝对/~/ 路径', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orca-ssh-validate-'))
  const file = path.join(dir, 'a.txt')
  const link = path.join(dir, 'link')
  const readonlyDir = path.join(dir, 'ro')
  try {
    writeFileSync(file, 'ok')
    symlinkSync(dir, link)
    assert.equal((await validateLocalPathInput('', 'dir', true)).ok, false)
    assert.equal((await validateLocalPathInput('relative/path', 'dir', true)).ok, false)
    assert.equal((await validateLocalPathInput(path.join(dir, 'missing'), 'dir', true)).ok, false)
    assert.equal((await validateLocalPathInput(file, 'dir', true)).ok, false)
    assert.equal((await validateLocalPathInput(link, 'dir', true)).ok, false)
    assert.equal((await validateLocalPathInput(dir, 'dir', true)).ok, true)
    assert.equal((await validateLocalPathInput(file, 'file', false)).ok, true)
    assert.equal((await validateLocalPathInput(file, 'filesOrFolders', false)).ok, true)
    assert.equal((await validateLocalPathInput(link, 'filesOrFolders', false)).ok, false)

    // Best-effort read-only check (skipped when running as root).
    const { mkdirSync } = await import('node:fs')
    mkdirSync(readonlyDir, { mode: 0o555 })
    chmodSync(readonlyDir, 0o555)
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      assert.equal((await validateLocalPathInput(readonlyDir, 'dir', true)).ok, false)
    }
  } finally {
    try { chmodSync(readonlyDir, 0o755) } catch { /* ignore */ }
    rmSync(dir, { recursive: true, force: true })
  }
})

test('worker 下载与另存副本：原生弹窗 Failed to open display 时返回 needsManualPath 而非报错，走手动目录兜底成功', async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'orca-ssh-fallback-'))
  const server = new MockSshServer({ users: { dev: { password: 'pw' } } })
  const port = await server.start()
  server.writeRemoteFile('hello.txt', 'fallback-ok')

  const host = mockHost({ results: { 'statusBar.update': { ok: true }, 'notifications.show': { delivered: true } } })
  let rt!: WorkerRuntime
  const worker = await mountWorker(
    {
      default(orca: OrcaWorkerApi) {
        rt = registerWorkerHandlers(orca, {
          sshOptions: { autoAcceptHostKeyInTests: true },
          editSyncOptions: { cacheRootDir: path.join(dir, 'cache'), debounceMs: 20, pollIntervalMs: 60 },
          dialogs: {
            async pickFiles() {
              return { cancelled: true, paths: [], error: 'Failed to open display', fallbackRequired: true }
            },
            async pickFolder() {
              return { cancelled: true, error: 'Gtk-WARNING **: Failed to open display', fallbackRequired: true }
            },
            async openInEditor() {
              return { editorUsed: 'mock' }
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

  const prevWindow = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const prevDocument = Object.getOwnPropertyDescriptor(globalThis, 'document')
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: { getElementById: () => null }
  })
  Object.defineProperty(globalThis, 'window', {
    configurable: true,
    value: {
      orca: {
        plugin: {
          request: (name: string, input?: unknown) => worker.request(name as never, input as never)
        }
      }
    }
  })

  try {
    const { server: saved } = await worker.request('server.save', {
      name: 'fb-srv',
      host: '127.0.0.1',
      port,
      username: 'dev',
      authType: 'password',
      password: 'pw'
    })
    const { session } = await worker.request('session.connect', { serverId: saved.id })

    // 1. Download with pickFolder returns needsManualPath (no uncaught error / no thrown error)
    const promptRes = await worker.request('sftp.downloadToLocal', {
      sessionId: session.sessionId,
      remotePath: '/hello.txt',
      isDirectory: false,
      pickFolder: true
    })
    assert.equal(promptRes.needsManualPath, true)
    assert.equal(promptRes.cancelled, false)
    assert.ok(promptRes.defaultDir)
    assert.match(promptRes.error || '', /Failed to open display/)

    // 2. Reject missing manual directory when requireExistingWritableDir is set
    await assert.rejects(
      worker.request('sftp.downloadToLocal', {
        sessionId: session.sessionId,
        remotePath: '/hello.txt',
        isDirectory: false,
        localDestDir: path.join(dir, 'nope'),
        pickFolder: false,
        requireExistingWritableDir: true
      }),
      /不存在/
    )

    // 3. Valid manual directory completes download cleanly
    const dlRes = await worker.request('sftp.downloadToLocal', {
      sessionId: session.sessionId,
      remotePath: '/hello.txt',
      isDirectory: false,
      localDestDir: dir,
      pickFolder: false,
      requireExistingWritableDir: true
    })
    assert.equal(dlRes.task?.status, 'completed')
    assert.equal(parentLocalDir(dlRes.task!.localPath), dir)

    // 4. saveEditCopy falls back via pickManualDir callback and updates remembered dir
    const edit = (await worker.request('edit.openRemote', { sessionId: session.sessionId, remotePath: '/hello.txt' }))
      .editSession!
    let pickedDir = ''
    const { mkdirSync } = await import('node:fs')
    const copyDir = path.join(dir, 'copies')
    mkdirSync(copyDir)
    await saveEditCopy(edit.editId, {
      defaultDir: dir,
      onPickedDir: (d) => { pickedDir = d },
      pickManualDir: async (opts) => {
        assert.equal(opts.defaultValue, dir)
        return copyDir
      }
    })
    assert.equal(pickedDir, copyDir)

    // 5. local.pickFiles & local.pickKeyFile propagate fallbackRequired
    const pf = await worker.request('local.pickFiles', { multiple: true })
    assert.equal(pf.fallbackRequired, true)
    const pk = await worker.request('local.pickKeyFile')
    assert.equal(pk.fallbackRequired, true)
  } finally {
    if (prevWindow) Object.defineProperty(globalThis, 'window', prevWindow)
    else Reflect.deleteProperty(globalThis, 'window')
    if (prevDocument) Object.defineProperty(globalThis, 'document', prevDocument)
    else Reflect.deleteProperty(globalThis, 'document')
    await worker.deactivate()
    await server.stop()
    rmSync(dir, { recursive: true, force: true })
  }
})
