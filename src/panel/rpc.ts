import type { PluginPanelEvents, PluginRequestInput, PluginRequestOutput, PluginRequests } from 'orca'
import { toJson } from '../shared/format.ts'
import '../shared/protocol.ts'

export async function rpc<K extends keyof PluginRequests>(
  name: K,
  input?: PluginRequestInput<K>,
  timeoutMs = 60_000
): Promise<PluginRequestOutput<K>> {
  const api = window.orca
  if (!api?.plugin?.request) {
    throw new Error('Orca 插件通信通道未就绪')
  }
  // postMessage preserves undefined fields, but Orca validates input as JSON before dispatch.
  // Omitted credentials mean “keep”, while explicit null means “clear”.
  const payload = input === undefined ? undefined : toJson(input)
  return api.plugin.request(name, payload as never, { timeoutMs })
}

export function onWorkerEvent<K extends keyof PluginPanelEvents>(
  event: K,
  handler: (payload: PluginPanelEvents[K]) => void
): () => void {
  const api = window.orca
  if (!api?.plugin?.on) return () => {}
  const disposable = api.plugin.on(event, handler as never)
  return () => disposable.dispose()
}

export function showToast(message: string, kind: 'info' | 'success' | 'warning' | 'error' = 'info', durationMs = 3600): void {
  const root = document.getElementById('toast-root')
  if (!root) return
  const el = document.createElement('div')
  el.className = `toast ${kind}`
  el.textContent = message
  root.appendChild(el)
  setTimeout(() => {
    el.remove()
  }, durationMs)
}

export function parentLocalDir(localPath: string): string {
  const trimmed = localPath.replace(/[\\/]+$/, '')
  const sepIdx = Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'))
  if (sepIdx < 0) return trimmed
  if (sepIdx === 0) return '/'
  if (sepIdx === 2 && /^[a-z]:/i.test(trimmed)) return trimmed.slice(0, 3)
  return trimmed.slice(0, sepIdx)
}

export interface SaveEditCopyOptions {
  defaultDir?: string
  onPickedDir?: (dir: string) => void
  pickManualDir?: (opts: { title: string; defaultValue: string; reason?: string }) => Promise<string | null>
}

export async function saveEditCopy(editId: string, options?: SaveEditCopyOptions): Promise<void> {
  let result = await rpc('edit.saveLocalCopyTo', { editId, pickFolder: true }, 120_000)
  if (result.needsManualPath) {
    if (!options?.pickManualDir) {
      throw new Error(result.error ? `选择本地目录失败：${result.error}` : '系统文件选择框不可用')
    }
    const chosen = await options.pickManualDir({
      title: '选择本地副本另存目录',
      defaultValue: options.defaultDir || result.defaultDir || '~/Downloads',
      reason: result.error
    })
    if (!chosen) return
    result = await rpc(
      'edit.saveLocalCopyTo',
      { editId, destDir: chosen, pickFolder: false, requireExistingWritableDir: true },
      120_000
    )
    if (result.savedPath) options.onPickedDir?.(chosen)
  } else if (result.savedPath) {
    options?.onPickedDir?.(parentLocalDir(result.savedPath))
  }
  if (result.savedPath) showToast('本地副本已另存到 ' + result.savedPath, 'success')
}

export function reportError(err: unknown): void {
  showToast(err instanceof Error ? err.message : String(err), 'error')
}
