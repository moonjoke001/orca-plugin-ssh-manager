/**
 * Pure formatting and POSIX path/mode utilities shared between worker and panel.
 */

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B'
  if (bytes < 1024) return `${Math.round(bytes)} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = bytes / 1024
  let idx = 0
  while (value >= 1024 && idx < units.length - 1) {
    value /= 1024
    idx++
  }
  return `${value >= 100 ? value.toFixed(0) : value >= 10 ? value.toFixed(1) : value.toFixed(2)} ${units[idx]}`
}

export function formatPosixPermissions(mode: number, type?: 'file' | 'directory' | 'symlink' | 'other'): string {
  const fileTypeBits = mode & 0o170000
  let prefix = '-'
  if (type === 'directory' || fileTypeBits === 0o040000) prefix = 'd'
  else if (type === 'symlink' || fileTypeBits === 0o120000) prefix = 'l'
  else if (fileTypeBits === 0o020000) prefix = 'c'
  else if (fileTypeBits === 0o060000) prefix = 'b'
  else if (fileTypeBits === 0o010000) prefix = 'p'
  else if (fileTypeBits === 0o140000) prefix = 's'

  const perms = [
    mode & 0o400 ? 'r' : '-',
    mode & 0o200 ? 'w' : '-',
    mode & 0o100 ? (mode & 0o4000 ? 's' : 'x') : mode & 0o4000 ? 'S' : '-',
    mode & 0o040 ? 'r' : '-',
    mode & 0o020 ? 'w' : '-',
    mode & 0o010 ? (mode & 0o2000 ? 's' : 'x') : mode & 0o2000 ? 'S' : '-',
    mode & 0o004 ? 'r' : '-',
    mode & 0o002 ? 'w' : '-',
    mode & 0o001 ? (mode & 0o1000 ? 't' : 'x') : mode & 0o1000 ? 'T' : '-'
  ].join('')

  return `${prefix}${perms}`
}

export function formatOctalMode(mode: number): string {
  return (mode & 0o7777).toString(8).padStart(4, '0')
}

export function normalizeRemotePath(input: string): string {
  const raw = (input || '/').replace(/\\/g, '/')
  const parts = raw.split('/')
  const stack: string[] = []
  for (const part of parts) {
    if (!part || part === '.') continue
    if (part === '..') {
      stack.pop()
    } else {
      stack.push(part)
    }
  }
  return '/' + stack.join('/')
}

export function joinRemotePath(base: string, ...segments: string[]): string {
  let result = normalizeRemotePath(base)
  for (const seg of segments) {
    if (!seg) continue
    if (seg.startsWith('/')) {
      result = normalizeRemotePath(seg)
    } else {
      result = normalizeRemotePath(`${result === '/' ? '' : result}/${seg}`)
    }
  }
  return result
}

export function parentRemotePath(remotePath: string): string {
  const normalized = normalizeRemotePath(remotePath)
  if (normalized === '/') return '/'
  const idx = normalized.lastIndexOf('/')
  return idx <= 0 ? '/' : normalized.slice(0, idx)
}

export function basenameRemotePath(remotePath: string): string {
  const normalized = normalizeRemotePath(remotePath)
  if (normalized === '/') return '/'
  const idx = normalized.lastIndexOf('/')
  return normalized.slice(idx + 1)
}

export function formatDateTime(ms: number): string {
  if (!ms || !Number.isFinite(ms)) return '-'
  const d = new Date(ms)
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

export function escapeHtml(str: string): string {
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;')
}

const SYSTEM_MEDIA_EXT_RE =
  /\.(?:mp4|mov|mkv|webm|avi|m4v|mp3|wav|m4a|ogg|flac|png|jpg|jpeg|webp|gif|pdf)$/i

/** Returns true for media/PDF files that should open in the OS default app instead of a text editor. */
export function isSystemOpenMediaFile(fileName: string): boolean {
  const base = fileName.split(/[\\/]/).pop() || ''
  return SYSTEM_MEDIA_EXT_RE.test(base)
}

/** Ensures plain JSON compatibility (strips undefined object properties before Orca storage/IPC). */
export function toJson<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}
