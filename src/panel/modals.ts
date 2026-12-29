import { escapeHtml, formatBytes } from '../shared/format.ts'
import type {
  EditSyncSession,
  PortForwardConfig,
  PortForwardType,
  SshAuthPromptPayload,
  SshAuthType,
  SshConfigImportCandidate,
  SshGroup,
  SshHostKeyPromptPayload,
  SshPluginSettings,
  SshServerInput,
  SshServerProfile
} from '../shared/types.ts'
import { rpc, saveEditCopy, reportError, showToast } from './rpc.ts'
import type { PanelState } from './state.ts'

export interface ModalActions {
  refreshUI: () => void
  onServersChanged: (servers: SshServerProfile[]) => void
  onGroupsChanged: (groups: SshGroup[]) => void
  onSettingsChanged: (settings: SshPluginSettings) => void
  onRetryEditUpload: (editId: string) => Promise<void>
}

function mountModal(html: string, options: { wide?: boolean; closable?: boolean; onClose?: () => void } = {}): {
  backdrop: HTMLDivElement
  close: () => void
} {
  const root = document.getElementById('modal-root')!
  const backdrop = document.createElement('div')
  backdrop.className = 'modal-backdrop'
  backdrop.innerHTML = `<div class="modal-card ${options.wide ? 'wide' : ''}">${html}</div>`
  root.appendChild(backdrop)

  let closed = false
  const close = () => {
    if (closed) return
    closed = true
    window.removeEventListener('keydown', onKey)
    backdrop.remove()
    options.onClose?.()
  }

  const onKey = (ev: KeyboardEvent) => {
    if (root.lastElementChild === backdrop && ev.key === 'Escape' && options.closable !== false) {
      close()
    }
  }
  window.addEventListener('keydown', onKey)

  if (options.closable !== false) {
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop) close()
    })
  }
  backdrop.querySelectorAll('[data-modal-close]').forEach((btn) => {
    btn.addEventListener('click', () => close())
  })
  return { backdrop, close }
}

function bindSave(backdrop: HTMLElement, selector: string, save: () => Promise<void>): void {
  const button = backdrop.querySelector<HTMLButtonElement>(selector)!
  const error = document.createElement('div')
  error.className = 'callout danger'
  error.setAttribute('role', 'alert')
  error.hidden = true
  backdrop.querySelector('.modal-footer')!.before(error)
  button.addEventListener('click', async () => {
    error.hidden = true
    button.disabled = true
    try {
      await save()
    } catch (err) {
      error.textContent = '保存失败：' + (err instanceof Error ? err.message : String(err))
      error.hidden = false
    } finally {
      button.disabled = false
    }
  })
}

export function openConfirmModal(opts: {
  title: string
  message: string
  confirmText?: string
  danger?: boolean
}): Promise<boolean> {
  return new Promise((resolve) => {
    let resolved = false
    const finish = (val: boolean) => {
      if (resolved) return
      resolved = true
      close()
      resolve(val)
    }
    const { backdrop, close } = mountModal(
      `
      <div class="modal-header">
        <span>${escapeHtml(opts.title)}</span>
        <button class="btn btn-ghost btn-icon" data-modal-close>✕</button>
      </div>
      <div class="modal-body">
        <div class="${opts.danger ? 'callout danger' : 'callout'}">${escapeHtml(opts.message)}</div>
      </div>
      <div class="modal-footer">
        <div class="modal-footer-right">
          <button class="btn" data-modal-close>取消</button>
          <button class="btn ${opts.danger ? 'btn-danger' : 'btn-primary'}" data-confirm-ok>${escapeHtml(opts.confirmText || '确认')}</button>
        </div>
      </div>
      `,
      {
        onClose: () => {
          if (!resolved) {
            resolved = true
            resolve(false)
          }
        }
      }
    )
    backdrop.querySelector('[data-confirm-ok]')?.addEventListener('click', () => finish(true))
  })
}

export interface LocalPathFallbackOptions {
  title: string
  mode: 'dir' | 'files' | 'folder'
  defaultValue?: string
  reason?: string
  confirmText?: string
  allowBrowserPicker?: boolean
}

export interface LocalPathFallbackResult {
  paths: string[]
  useBrowserPicker?: boolean
}

function summarizeDialogError(reason?: string): string {
  if (!reason) return '未检测到可用的图形文件选择对话框'
  const lastLine = reason.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).pop() || reason.trim()
  return lastLine.length > 180 ? lastLine.slice(0, 177) + '…' : lastLine
}

export function openLocalPathFallbackModal(opts: LocalPathFallbackOptions): Promise<LocalPathFallbackResult | null> {
  const isFiles = opts.mode === 'files'
  const kind = opts.mode === 'dir' ? 'dir' : isFiles ? 'filesOrFolders' : 'dir'
  const label =
    opts.mode === 'dir'
      ? '本地保存目录（支持 ~/ 开头，须已存在且可写）'
      : isFiles
        ? '本地文件路径（每行一个，支持 ~/ 开头）'
        : '本地文件夹路径（支持 ~/ 开头）'
  const placeholder = opts.mode === 'dir' ? '~/Downloads' : isFiles ? '~/Downloads/example.txt' : '~/Downloads/folder'
  const reasonText = summarizeDialogError(opts.reason)

  return new Promise((resolve) => {
    let resolved = false
    const finish = (val: LocalPathFallbackResult | null) => {
      if (resolved) return
      resolved = true
      close()
      resolve(val)
    }
    const { backdrop, close } = mountModal(
      `
      <div class="modal-header">
        <span>${escapeHtml(opts.title)}</span>
        <button class="btn btn-ghost btn-icon" data-modal-close>✕</button>
      </div>
      <div class="modal-body">
        <div class="callout warning">
          <div>系统文件选择框不可用，已切换为手动路径输入。</div>
          <div class="form-hint" style="margin-top:4px;word-break:break-word">${escapeHtml(reasonText)}</div>
        </div>
        <div class="form-row">
          <label class="form-label">${escapeHtml(label)}</label>
          ${
            isFiles
              ? `<textarea class="textarea" data-fallback-path placeholder="${escapeHtml(placeholder)}">${escapeHtml(opts.defaultValue || '')}</textarea>`
              : `<input class="input" data-fallback-path value="${escapeHtml(opts.defaultValue || '')}" placeholder="${escapeHtml(placeholder)}" style="font-family:var(--font-mono)" />`
          }
          <div class="form-hint">${isFiles ? '可填写多个绝对路径或 ~/ 路径，按 Ctrl/⌘+Enter 确认。' : '输入目录路径后按 Enter 确认，提交前会校验目录存在且可写。'}</div>
        </div>
        <div class="callout danger" role="alert" data-fallback-err hidden></div>
      </div>
      <div class="modal-footer">
        ${opts.allowBrowserPicker ? '<button class="btn" type="button" data-fallback-browser>改用浏览器选择</button>' : '<span></span>'}
        <div class="modal-footer-right">
          <button class="btn" type="button" data-modal-close>取消</button>
          <button class="btn btn-primary" type="button" data-fallback-ok>${escapeHtml(opts.confirmText || '确认')}</button>
        </div>
      </div>
      `,
      {
        onClose: () => {
          if (!resolved) {
            resolved = true
            resolve(null)
          }
        }
      }
    )

    const field = backdrop.querySelector<HTMLInputElement | HTMLTextAreaElement>('[data-fallback-path]')!
    const okBtn = backdrop.querySelector<HTMLButtonElement>('[data-fallback-ok]')!
    const errBox = backdrop.querySelector<HTMLDivElement>('[data-fallback-err]')!
    field.focus()
    if (field instanceof HTMLInputElement) field.select()

    const showErr = (msg: string) => {
      errBox.textContent = msg
      errBox.hidden = false
    }

    const submit = async () => {
      errBox.hidden = true
      const rawPaths = isFiles
        ? field.value.split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
        : [field.value.trim()].filter(Boolean)
      if (rawPaths.length === 0) {
        showErr(opts.mode === 'dir' ? '请输入本地目录路径' : '请输入至少一个本地路径')
        return
      }
      okBtn.disabled = true
      try {
        const resolvedPaths: string[] = []
        for (const p of rawPaths) {
          const check = await rpc('local.validatePath', {
            path: p,
            kind,
            requireWritable: opts.mode === 'dir'
          })
          if (!check.ok || !check.resolvedPath) {
            showErr(check.error || `路径不可用：${p}`)
            return
          }
          resolvedPaths.push(check.resolvedPath)
        }
        finish({ paths: resolvedPaths })
      } catch (err) {
        showErr(err instanceof Error ? err.message : String(err))
      } finally {
        okBtn.disabled = false
      }
    }

    okBtn.addEventListener('click', () => void submit())
    backdrop.querySelector('[data-fallback-browser]')?.addEventListener('click', () => {
      finish({ paths: [], useBrowserPicker: true })
    })
    field.addEventListener('keydown', (ev: Event) => {
      const e = ev as KeyboardEvent
      if (isFiles) {
        if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
          e.preventDefault()
          void submit()
        }
      } else if (e.key === 'Enter') {
        e.preventDefault()
        void submit()
      }
    })
  })
}

export function saveEditCopyWithFallback(state: PanelState, editId: string): Promise<void> {
  return saveEditCopy(editId, {
    defaultDir: state.lastLocalDownloadDir || state.settings.defaultDownloadDir || '~/Downloads',
    onPickedDir: (dir) => {
      state.lastLocalDownloadDir = dir
    },
    pickManualDir: async ({ title, defaultValue, reason }) => {
      const picked = await openLocalPathFallbackModal({
        title,
        mode: 'dir',
        defaultValue,
        reason,
        confirmText: '确认并另存'
      })
      return picked?.paths[0] ?? null
    }
  })
}

export function openPromptModal(opts: {
  title: string
  label: string
  defaultValue?: string
  placeholder?: string
  confirmText?: string
}): Promise<string | null> {
  return new Promise((resolve) => {
    let resolved = false
    const finish = (val: string | null) => {
      if (resolved) return
      resolved = true
      close()
      resolve(val)
    }
    const { backdrop, close } = mountModal(
      `
      <div class="modal-header">
        <span>${escapeHtml(opts.title)}</span>
        <button class="btn btn-ghost btn-icon" data-modal-close>✕</button>
      </div>
      <div class="modal-body">
        <div class="form-row">
          <label class="form-label">${escapeHtml(opts.label)}</label>
          <input class="input" data-prompt-input value="${escapeHtml(opts.defaultValue || '')}" placeholder="${escapeHtml(opts.placeholder || '')}" />
        </div>
      </div>
      <div class="modal-footer">
        <div class="modal-footer-right">
          <button class="btn" data-modal-close>取消</button>
          <button class="btn btn-primary" data-prompt-ok>${escapeHtml(opts.confirmText || '确定')}</button>
        </div>
      </div>
      `,
      {
        onClose: () => {
          if (!resolved) {
            resolved = true
            resolve(null)
          }
        }
      }
    )
    const input = backdrop.querySelector<HTMLInputElement>('[data-prompt-input]')!
    input.focus()
    input.select()
    const submit = () => {
      const val = input.value.trim()
      if (!val) return
      finish(val)
    }
    backdrop.querySelector('[data-prompt-ok]')?.addEventListener('click', submit)
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') submit()
    })
  })
}

export function openGroupModal(
  state: PanelState,
  actions: ModalActions,
  editing?: SshGroup,
  defaultParentId: string | null = null
): void {
  const colors = ['#3b82f6', '#22c55e', '#f59e0b', '#ef4444', '#a855f7', '#06b6d4', '#ec4899', '#64748b']
  const parentOptions = state.groups
    .filter((g) => g.id !== editing?.id)
    .map(
      (g) =>
        `<option value="${escapeHtml(g.id)}" ${(editing ? editing.parentId : defaultParentId) === g.id ? 'selected' : ''}>${escapeHtml(g.name)}</option>`
    )
    .join('')

  const selectedColor = editing?.color || '#3b82f6'
  const { backdrop, close } = mountModal(`
    <div class="modal-header">
      <span>${editing ? '编辑分组' : '新建服务器分组'}</span>
      <button class="btn btn-ghost btn-icon" data-modal-close>✕</button>
    </div>
    <div class="modal-body">
      <div class="form-row">
        <label class="form-label">分组名称 *</label>
        <input class="input" name="name" value="${escapeHtml(editing?.name || '')}" placeholder="例如：生产环境 / 华东集群" />
      </div>
      <div class="form-row">
        <label class="form-label">上级分组（支持多级分组树）</label>
        <select class="select" name="parentId">
          <option value="">无（顶级分组）</option>
          ${parentOptions}
        </select>
      </div>
      <div class="form-row">
        <label class="form-label">标识颜色</label>
        <div class="inline-input-row">
          ${colors
            .map(
              (c) =>
                `<button type="button" class="btn btn-icon" data-color="${c}" style="background:${c};border-color:${c === selectedColor ? '#fff' : 'transparent'};width:22px;height:22px;border-radius:999px;"></button>`
            )
            .join('')}
        </div>
      </div>
    </div>
    <div class="modal-footer">
      <div class="modal-footer-right">
        <button class="btn" data-modal-close>取消</button>
        <button class="btn btn-primary" data-save-group>保存分组</button>
      </div>
    </div>
  `)

  let chosenColor = selectedColor
  backdrop.querySelectorAll<HTMLButtonElement>('[data-color]').forEach((btn) => {
    btn.addEventListener('click', () => {
      chosenColor = btn.dataset.color || '#3b82f6'
      backdrop.querySelectorAll<HTMLButtonElement>('[data-color]').forEach((b) => {
        b.style.borderColor = b === btn ? '#ffffff' : 'transparent'
      })
    })
  })

  const nameInput = backdrop.querySelector<HTMLInputElement>('input[name="name"]')!
  nameInput.focus()

  bindSave(backdrop, '[data-save-group]', async () => {
    const name = nameInput.value.trim()
    const parentId = backdrop.querySelector<HTMLSelectElement>('select[name="parentId"]')!.value || null
    if (!name) throw new Error('请输入分组名称')
    const res = await rpc('group.save', { id: editing?.id, name, parentId, color: chosenColor })
    actions.onGroupsChanged(res.groups)
    showToast(editing ? '分组已更新' : '分组已创建', 'success')
    close()
  })
}

export function openMoveGroupModal(state: PanelState, actions: ModalActions, server: SshServerProfile): void {
  const options = state.groups
    .map((g) => `<option value="${escapeHtml(g.id)}" ${server.groupId === g.id ? 'selected' : ''}>${escapeHtml(g.name)}</option>`)
    .join('')

  const { backdrop, close } = mountModal(`
    <div class="modal-header">
      <span>移动「${escapeHtml(server.name)}」到分组</span>
      <button class="btn btn-ghost btn-icon" data-modal-close>✕</button>
    </div>
    <div class="modal-body">
      <div class="form-row">
        <label class="form-label">目标分组</label>
        <select class="select" name="groupId">
          <option value="">未分组</option>
          ${options}
        </select>
      </div>
    </div>
    <div class="modal-footer">
      <div class="modal-footer-right">
        <button class="btn" data-modal-close>取消</button>
        <button class="btn btn-primary" data-move-ok>移动</button>
      </div>
    </div>
  `)

  backdrop.querySelector('[data-move-ok]')?.addEventListener('click', async () => {
    const groupId = backdrop.querySelector<HTMLSelectElement>('select[name="groupId"]')!.value || null
    try {
      const res = await rpc('server.moveGroup', { serverId: server.id, groupId })
      actions.onServersChanged(res.servers)
      showToast('已更新服务器分组', 'success')
      close()
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error')
    }
  })
}

export function openServerModal(
  state: PanelState,
  actions: ModalActions,
  editing?: SshServerProfile,
  defaultGroupId: string | null = null
): void {
  const groupOpts = state.groups
    .map(
      (g) =>
        `<option value="${escapeHtml(g.id)}" ${(editing ? editing.groupId : defaultGroupId) === g.id ? 'selected' : ''}>${escapeHtml(g.name)}</option>`
    )
    .join('')
  const jumpOpts = state.servers
    .filter((s) => s.id !== editing?.id)
    .map(
      (s) =>
        `<option value="${escapeHtml(s.id)}" ${editing?.jumpHostId === s.id ? 'selected' : ''}>${escapeHtml(s.name)} (${escapeHtml(s.username)}@${escapeHtml(s.host)}:${s.port})</option>`
    )
    .join('')

  const authType: SshAuthType = editing?.authType || 'password'
  const { backdrop, close } = mountModal(
    `
    <div class="modal-header">
      <span>${editing ? `编辑服务器 · ${escapeHtml(editing.name)}` : '新建 SSH 服务器'}</span>
      <button class="btn btn-ghost btn-icon" data-modal-close>✕</button>
    </div>
    <div class="modal-body">
      <div class="form-grid">
        <div class="form-row">
          <label class="form-label">名称 *</label>
          <input class="input" name="name" value="${escapeHtml(editing?.name || '')}" placeholder="例如：生产 API 节点 01" />
        </div>
        <div class="form-row">
          <label class="form-label">所属分组</label>
          <select class="select" name="groupId">
            <option value="">未分组</option>
            ${groupOpts}
          </select>
        </div>
        <div class="form-row">
          <label class="form-label">主机地址 (Host / IP) *</label>
          <input class="input" name="host" value="${escapeHtml(editing?.host || '')}" placeholder="192.168.1.10 或 prod.example.com" />
        </div>
        <div class="form-row">
          <label class="form-label">端口 *</label>
          <input class="input" name="port" type="number" min="1" max="65535" value="${editing?.port ?? 22}" />
        </div>
        <div class="form-row">
          <label class="form-label">用户名 *</label>
          <input class="input" name="username" value="${escapeHtml(editing?.username || 'root')}" placeholder="root / ubuntu" />
        </div>
        <div class="form-row">
          <label class="form-label">认证方式</label>
          <select class="select" name="authType">
            <option value="password" ${authType === 'password' ? 'selected' : ''}>账号密码认证 (Password)</option>
            <option value="privateKey" ${authType === 'privateKey' ? 'selected' : ''}>私钥证书认证 (Private Key)</option>
            <option value="agent" ${authType === 'agent' ? 'selected' : ''}>SSH Agent (SSH_AUTH_SOCK)</option>
            <option value="keyboardInteractive" ${authType === 'keyboardInteractive' ? 'selected' : ''}>Keyboard-Interactive / MFA (2FA)</option>
          </select>
        </div>

        <div class="form-row full" data-auth-section="password">
          <label class="form-label">登录密码（加密存储于 Orca secrets:own）</label>
          <input class="input" name="password" type="password" placeholder="${editing?.hasPassword ? '已安全保存（留空则保持不变）' : '请输入 SSH 登录密码'}" />
        </div>

        <div class="form-row full" data-auth-section="privateKey">
          <label class="form-label">本机私钥文件路径</label>
          <div class="inline-input-row">
            <input class="input" name="privateKeyPath" value="${escapeHtml(editing?.privateKeyPath || '')}" placeholder="~/.ssh/id_ed25519 或 ~/.ssh/id_rsa" />
            <button type="button" class="btn" data-pick-key>选择文件</button>
          </div>
        </div>
        <div class="form-row full" data-auth-section="privateKey">
          <label class="form-label">或直接粘贴 PEM / OpenSSH 私钥正文（加密存储）</label>
          <textarea class="textarea" name="privateKeyText" placeholder="${editing?.hasPrivateKeyText ? '已安全保存私钥正文（留空保持不变）' : '-----BEGIN OPENSSH PRIVATE KEY-----'}"></textarea>
        </div>
        <div class="form-row full" data-auth-section="privateKey">
          <label class="form-label">私钥口令 Passphrase（可选，加密存储）</label>
          <input class="input" name="passphrase" type="password" placeholder="${editing?.hasPassphrase ? '已安全保存口令（留空保持不变）' : '若私钥未加密可留空'}" />
        </div>

        <div class="form-row full" data-auth-section="agent">
          <label class="checkbox-row">
            <input type="checkbox" name="agentForward" ${editing?.agentForward ? 'checked' : ''} />
            <span>启用 SSH Agent Forwarding (-A)</span>
          </label>
          <div class="form-hint">自动使用系统 SSH_AUTH_SOCK / OpenSSH Agent 中已加载的密钥。</div>
        </div>

        <div class="form-row full" data-auth-section="keyboardInteractive">
          <div class="callout">连接时若服务器要求输入动态验证码（Google Authenticator / TOTP / MFA），将自动弹出交互式验证窗口。</div>
        </div>

        <div class="form-row full">
          <label class="form-label">跳板机（Jump Host / Bastion，可选）</label>
          <select class="select" name="jumpHostId">
            <option value="">直连目标主机（不使用跳板机）</option>
            ${jumpOpts}
          </select>
        </div>

        <div class="form-row">
          <label class="form-label">标签（逗号分隔）</label>
          <input class="input" name="tags" value="${escapeHtml((editing?.tags || []).join(', '))}" placeholder="prod, k8s, 华东" />
        </div>
        <div class="form-row">
          <label class="form-label">初始 SFTP 路径（可选）</label>
          <input class="input" name="startupPath" value="${escapeHtml(editing?.startupPath || '')}" placeholder="留空自动进入用户主目录" />
        </div>

        <div class="form-row">
          <label class="form-label">KeepAlive 心跳间隔（秒）</label>
          <input class="input" name="keepaliveIntervalSec" type="number" min="0" max="600" value="${editing?.keepaliveIntervalSec ?? ''}" placeholder="默认 ${state.settings.defaultKeepaliveSec}s" />
        </div>
        <div class="form-row">
          <label class="form-label">连接超时（秒）</label>
          <input class="input" name="readyTimeoutSec" type="number" min="3" max="120" value="${editing?.readyTimeoutSec ?? ''}" placeholder="默认 ${state.settings.defaultTimeoutSec}s" />
        </div>

        <div class="form-row full">
          <label class="checkbox-row">
            <input type="checkbox" name="favorite" ${editing?.favorite ? 'checked' : ''} />
            <span>收藏置顶到常用列表</span>
          </label>
        </div>
      </div>

      <div data-test-output style="display:none"></div>
    </div>
    <div class="modal-footer">
      <button class="btn" type="button" data-test-conn>测试连接</button>
      <span class="form-hint">测试可选，失败后仍可保存</span>
      <div class="modal-footer-right">
        <button class="btn" type="button" data-modal-close>取消</button>
        <button class="btn btn-primary" type="button" data-save-server>保存服务器</button>
      </div>
    </div>
    `,
    { wide: true }
  )

  const authSelect = backdrop.querySelector<HTMLSelectElement>('select[name="authType"]')!
  const syncAuthSections = () => {
    const val = authSelect.value
    backdrop.querySelectorAll<HTMLElement>('[data-auth-section]').forEach((el) => {
      el.style.display = el.dataset.authSection === val ? '' : 'none'
    })
  }
  syncAuthSections()
  authSelect.addEventListener('change', syncAuthSections)

  backdrop.querySelector('[data-pick-key]')?.addEventListener('click', async () => {
    try {
      const res = await rpc('local.pickKeyFile')
      const input = backdrop.querySelector<HTMLInputElement>('input[name="privateKeyPath"]')!
      if (!res.cancelled && res.path) {
        input.value = res.path
      } else if (res.error || res.fallbackRequired) {
        input.focus()
        showToast('系统文件选择框不可用，请直接在此输入私钥路径（例如 ~/.ssh/id_ed25519）', 'warning', 4600)
      }
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error')
    }
  })

  const collectInput = (): SshServerInput & { port: number } => {
    const getVal = (sel: string) => backdrop.querySelector<HTMLInputElement | HTMLSelectElement | HTMLTextAreaElement>(sel)!.value
    const keepaliveRaw = getVal('input[name="keepaliveIntervalSec"]').trim()
    const timeoutRaw = getVal('input[name="readyTimeoutSec"]').trim()
    const pw = getVal('input[name="password"]')
    const keyText = getVal('textarea[name="privateKeyText"]')
    const keyPath = getVal('input[name="privateKeyPath"]').trim()
    const pass = getVal('input[name="passphrase"]')

    return {
      id: editing?.id,
      name: getVal('input[name="name"]').trim(),
      groupId: getVal('select[name="groupId"]') || null,
      host: getVal('input[name="host"]').trim(),
      port: Number(getVal('input[name="port"]')),
      username: getVal('input[name="username"]').trim(),
      authType: getVal('select[name="authType"]') as SshAuthType,
      privateKeyPath: keyText.trim() ? undefined : keyPath || undefined,
      password: pw !== '' ? pw : undefined,
      privateKeyText: keyText.trim() !== '' ? keyText : keyPath ? null : undefined,
      passphrase: pass !== '' ? pass : undefined,
      agentForward: backdrop.querySelector<HTMLInputElement>('input[name="agentForward"]')!.checked,
      jumpHostId: getVal('select[name="jumpHostId"]') || null,
      tags: getVal('input[name="tags"]')
        .split(/[,，]/)
        .map((s) => s.trim())
        .filter(Boolean),
      startupPath: getVal('input[name="startupPath"]').trim() || undefined,
      keepaliveIntervalSec: keepaliveRaw ? Number(keepaliveRaw) : undefined,
      readyTimeoutSec: timeoutRaw ? Number(timeoutRaw) : undefined,
      favorite: backdrop.querySelector<HTMLInputElement>('input[name="favorite"]')!.checked
    }
  }

  const testBtn = backdrop.querySelector<HTMLButtonElement>('[data-test-conn]')!
  const testOutput = backdrop.querySelector<HTMLDivElement>('[data-test-output]')!
  testBtn.addEventListener('click', async () => {
    const config = collectInput()
    if (!config.host || !config.username) {
      showToast('请先填写主机地址与用户名', 'warning')
      return
    }
    testBtn.disabled = true
    testBtn.textContent = '正在测试…'
    testOutput.style.display = 'block'
    testOutput.className = 'callout'
    testOutput.textContent = '正在尝试建立 SSH 握手与认证…'
    try {
      const res = await rpc('server.test', { config }, 120_000)
      if (res.ok) {
        testOutput.className = 'callout success'
        testOutput.innerHTML = `<strong>连接成功</strong> · 延迟 ${res.latencyMs} ms${
          res.fingerprint ? `<div class="form-hint" style="margin-top:4px;font-family:var(--font-mono)">指纹：${escapeHtml(res.fingerprint)}</div>` : ''
        }`
      } else {
        testOutput.className = 'callout danger'
        testOutput.innerHTML = `<strong>连接失败 (${escapeHtml(res.errorCode || 'ERROR')})</strong> · 耗时 ${res.latencyMs} ms<div style="margin-top:3px">${escapeHtml(res.error || '未知错误')}</div>`
      }
    } catch (err) {
      testOutput.className = 'callout danger'
      testOutput.textContent = `测试异常：${err instanceof Error ? err.message : String(err)}`
    } finally {
      testBtn.disabled = false
      testBtn.textContent = '测试连接'
      testOutput.scrollIntoView({ block: 'nearest' })
    }
  })

  bindSave(backdrop, '[data-save-server]', async () => {
    const input = collectInput()
    if (!input.name || !input.host || !input.username) {
      throw new Error('请完整填写名称、主机地址与用户名')
    }
    if (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535) {
      throw new Error('端口号必须为 1–65535 之间的整数')
    }
    const res = await rpc('server.save', input)
    actions.onServersChanged(res.servers)
    showToast(editing ? '服务器配置已更新' : '服务器已添加', 'success')
    close()
  })
}

export async function openSshConfigImportModal(state: PanelState, actions: ModalActions): Promise<void> {
  const { backdrop, close } = mountModal(
    `
    <div class="modal-header">
      <span>导入本机 ~/.ssh/config</span>
      <button class="btn btn-ghost btn-icon" data-modal-close>✕</button>
    </div>
    <div class="modal-body" data-import-body>
      <div class="callout">正在扫描本机 ~/.ssh/config …</div>
    </div>
    <div class="modal-footer">
      <div class="modal-footer-right">
        <button class="btn" data-modal-close>关闭</button>
        <button class="btn btn-primary" data-do-import disabled>导入选中主机</button>
      </div>
    </div>
    `,
    { wide: true }
  )

  const bodyEl = backdrop.querySelector<HTMLDivElement>('[data-import-body]')!
  const importBtn = backdrop.querySelector<HTMLButtonElement>('[data-do-import]')!

  try {
    const scanned = await rpc('sshConfig.scan')
    if (!scanned.exists) {
      bodyEl.innerHTML = `<div class="callout warning">未找到本机 SSH 配置文件：<code>${escapeHtml(scanned.configPath)}</code></div>`
      return
    }
    if (scanned.candidates.length === 0) {
      bodyEl.innerHTML = `<div class="callout">已读取 <code>${escapeHtml(scanned.configPath)}</code>，但未发现可导入的具体 Host 条目（通配符 Host * 仅作为默认参数继承）。</div>`
      return
    }

    const groupOpts = state.groups
      .map((g) => `<option value="${escapeHtml(g.id)}">${escapeHtml(g.name)}</option>`)
      .join('')

    bodyEl.innerHTML = `
      <div class="form-grid">
        <div class="form-row">
          <label class="form-label">导入到分组</label>
          <select class="select" name="targetGroup">
            <option value="">未分组</option>
            ${groupOpts}
          </select>
        </div>
        <div class="form-row" style="justify-content:flex-end">
          <label class="checkbox-row">
            <input type="checkbox" name="overwriteExisting" />
            <span>覆盖同名/同地址的已有主机</span>
          </label>
        </div>
      </div>
      <div style="max-height:320px;overflow:auto;border:1px solid var(--border);border-radius:var(--radius)">
        <table class="data-table">
          <thead>
            <tr>
              <th style="width:28px"><input type="checkbox" data-check-all checked /></th>
              <th>别名</th>
              <th>地址</th>
              <th>认证 / 跳板机</th>
              <th>状态</th>
            </tr>
          </thead>
          <tbody>
            ${scanned.candidates
              .map(
                (c, i) => `
              <tr>
                <td><input type="checkbox" data-candidate-idx="${i}" ${c.alreadyExists ? '' : 'checked'} /></td>
                <td><strong>${escapeHtml(c.alias)}</strong></td>
                <td style="font-family:var(--font-mono)">${escapeHtml(c.username)}@${escapeHtml(c.host)}:${c.port}</td>
                <td class="form-hint">
                  ${c.identityFile ? `密钥: ${escapeHtml(c.identityFile)}` : 'SSH Agent'}
                  ${c.proxyJump ? `<br/>跳板机: ${escapeHtml(c.proxyJump)}` : ''}
                </td>
                <td>${c.alreadyExists ? '<span class="badge warning">已存在</span>' : '<span class="badge success">新增</span>'}</td>
              </tr>
            `
              )
              .join('')}
          </tbody>
        </table>
      </div>
    `
    importBtn.disabled = false

    const checkAll = bodyEl.querySelector<HTMLInputElement>('[data-check-all]')!
    checkAll.addEventListener('change', () => {
      bodyEl.querySelectorAll<HTMLInputElement>('[data-candidate-idx]').forEach((cb) => {
        cb.checked = checkAll.checked
      })
    })

    importBtn.addEventListener('click', async () => {
      const selected: SshConfigImportCandidate[] = []
      bodyEl.querySelectorAll<HTMLInputElement>('[data-candidate-idx]').forEach((cb) => {
        if (cb.checked) {
          const idx = Number(cb.dataset.candidateIdx)
          if (scanned.candidates[idx]) selected.push(scanned.candidates[idx])
        }
      })
      if (selected.length === 0) {
        showToast('请至少勾选一台主机', 'warning')
        return
      }
      const groupId = bodyEl.querySelector<HTMLSelectElement>('select[name="targetGroup"]')!.value || null
      const overwriteExisting = bodyEl.querySelector<HTMLInputElement>('input[name="overwriteExisting"]')!.checked
      importBtn.disabled = true
      try {
        const res = await rpc('sshConfig.import', { candidates: selected, groupId, overwriteExisting })
        actions.onServersChanged(res.servers)
        showToast(`成功导入 ${res.importedCount} 台主机${res.skippedCount ? `（跳过 ${res.skippedCount} 台重复）` : ''}`, 'success')
        close()
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'error')
        importBtn.disabled = false
      }
    })
  } catch (err) {
    bodyEl.innerHTML = `<div class="callout danger">扫描失败：${escapeHtml(err instanceof Error ? err.message : String(err))}</div>`
  }
}

export function openAuthPromptModal(payload: SshAuthPromptPayload): void {
  let answered = false
  const { backdrop, close } = mountModal(
    `
    <div class="modal-header">
      <span>${escapeHtml(payload.name || '交互式身份验证 (MFA / 2FA)')} · ${escapeHtml(payload.serverName)}</span>
      <button class="btn btn-ghost btn-icon" data-modal-close>✕</button>
    </div>
    <div class="modal-body">
      ${payload.instructions ? `<div class="callout">${escapeHtml(payload.instructions)}</div>` : ''}
      ${payload.prompts
        .map(
          (p, i) => `
        <div class="form-row">
          <label class="form-label">${escapeHtml(p.prompt)}</label>
          <input class="input" data-kbi-idx="${i}" type="${p.echo ? 'text' : 'password'}" autocomplete="off" />
        </div>
      `
        )
        .join('')}
    </div>
    <div class="modal-footer">
      <div class="modal-footer-right">
        <button class="btn" data-modal-close>取消</button>
        <button class="btn btn-primary" data-kbi-submit>提交验证</button>
      </div>
    </div>
    `,
    {
      onClose: () => {
        if (!answered) {
          answered = true
          void rpc('ssh.auth.respond', { promptId: payload.promptId, answers: [], cancelled: true }).catch(reportError)
        }
      }
    }
  )

  backdrop.dataset.promptId = payload.promptId
  const inputs = [...backdrop.querySelectorAll<HTMLInputElement>('[data-kbi-idx]')]
  inputs[0]?.focus()

  const submit = () => {
    if (answered) return
    answered = true
    const answers = inputs.map((el) => el.value)
    void rpc('ssh.auth.respond', { promptId: payload.promptId, answers, cancelled: false }).catch(reportError)
    close()
  }

  backdrop.querySelector('[data-kbi-submit]')?.addEventListener('click', submit)
  inputs.forEach((inp, i) => {
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        if (i < inputs.length - 1) inputs[i + 1].focus()
        else submit()
      }
    })
  })
}

export function openHostKeyModal(payload: SshHostKeyPromptPayload): void {
  let decided = false
  const isChanged = payload.status === 'changed'
  const { backdrop, close } = mountModal(
    `
    <div class="modal-header">
      <span>${isChanged ? '⚠ 警告：主机密钥指纹已变更！' : '首次连接 · 主机密钥指纹确认'}</span>
      <button class="btn btn-ghost btn-icon" data-modal-close>✕</button>
    </div>
    <div class="modal-body">
      <div class="callout ${isChanged ? 'danger' : 'warning'}">
        ${
          isChanged
            ? `主机 <strong>${escapeHtml(payload.host)}:${payload.port}</strong> 的 SSH 公钥指纹与之前记录不一致！这可能是服务器重装系统，也可能是中间人攻击（MITM）。请谨慎核对后再决定是否信任。`
            : `首次连接主机 <strong>${escapeHtml(payload.host)}:${payload.port}</strong>（${escapeHtml(payload.serverName)}），请核对其公钥指纹是否可信。`
        }
      </div>
      <div class="form-row">
        <label class="form-label">当前服务器指纹 ${payload.algorithm ? `(${escapeHtml(payload.algorithm)})` : ''}</label>
        <div class="code-block">${escapeHtml(payload.fingerprint)}</div>
      </div>
      ${
        payload.previousFingerprint
          ? `<div class="form-row">
              <label class="form-label">历史已记录指纹</label>
              <div class="code-block">${escapeHtml(payload.previousFingerprint)}</div>
            </div>`
          : ''
      }
    </div>
    <div class="modal-footer">
      <div class="modal-footer-right">
        <button class="btn" data-hk-reject>拒绝连接</button>
        <button class="btn ${isChanged ? 'btn-danger' : 'btn-primary'}" data-hk-accept>${
          isChanged ? '更新指纹并继续连接' : '信任并保存指纹'
        }</button>
      </div>
    </div>
    `,
    {
      onClose: () => {
        if (!decided) {
          decided = true
          void rpc('ssh.hostkey.respond', { promptId: payload.promptId, accepted: false }).catch(reportError)
        }
      }
    }
  )

  backdrop.dataset.promptId = payload.promptId
  const decide = (accepted: boolean) => {
    if (decided) return
    decided = true
    void rpc('ssh.hostkey.respond', { promptId: payload.promptId, accepted }).catch(reportError)
    close()
  }

  backdrop.querySelector('[data-hk-reject]')?.addEventListener('click', () => decide(false))
  backdrop.querySelector('[data-hk-accept]')?.addEventListener('click', () => decide(true))
}

export function openPortForwardsModal(state: PanelState, actions: ModalActions): void {
  const session = state.sessions.find((s) => s.sessionId === state.activeSessionId && s.status === 'connected')
  if (!session) {
    showToast('请先连接一个 SSH 会话后再配置端口转发', 'warning')
    return
  }

  const renderContent = (backdrop: HTMLElement) => {
    const activeForwards = state.portForwards.filter((f) => f.sessionId === session.sessionId)
    const server = state.servers.find((s) => s.id === session.serverId)
    const savedConfigs = server?.portForwards || []

    const listEl = backdrop.querySelector<HTMLDivElement>('[data-pf-list]')!
    const rows: string[] = []

    const seen = new Set<string>()
    for (const active of activeForwards) {
      seen.add(active.id)
      const desc =
        active.type === 'dynamic'
          ? `SOCKS5 ${active.bindHost}:${active.bindPort}`
          : active.type === 'local'
            ? `本地 ${active.bindHost}:${active.bindPort} → 远端 ${active.targetHost}:${active.targetPort}`
            : `远端 ${active.bindHost}:${active.bindPort} → 本地 ${active.targetHost}:${active.targetPort}`
      rows.push(`
        <tr>
          <td><strong>${escapeHtml(active.name)}</strong><div class="form-hint">${escapeHtml(desc)}</div></td>
          <td><span class="badge success">运行中</span> <span class="form-hint">${active.activeConnections} 连接 · ↓${formatBytes(active.bytesIn)} ↑${formatBytes(active.bytesOut)}</span></td>
          <td style="text-align:right">
            <button class="btn btn-xs btn-danger" data-pf-stop="${escapeHtml(active.id)}">停止</button>
          </td>
        </tr>
      `)
    }

    for (const saved of savedConfigs) {
      if (seen.has(saved.id)) continue
      const desc =
        saved.type === 'dynamic'
          ? `SOCKS5 ${saved.bindHost}:${saved.bindPort}`
          : saved.type === 'local'
            ? `本地 ${saved.bindHost}:${saved.bindPort} → 远端 ${saved.targetHost}:${saved.targetPort}`
            : `远端 ${saved.bindHost}:${saved.bindPort} → 本地 ${saved.targetHost}:${saved.targetPort}`
      rows.push(`
        <tr>
          <td><strong>${escapeHtml(saved.name)}</strong><div class="form-hint">${escapeHtml(desc)}</div></td>
          <td><span class="badge">已停止</span></td>
          <td style="text-align:right;display:flex;gap:4px;justify-content:flex-end">
            <button class="btn btn-xs btn-primary" data-pf-start-saved="${escapeHtml(saved.id)}">启动</button>
            <button class="btn btn-xs btn-ghost" data-pf-remove-saved="${escapeHtml(saved.id)}">删除</button>
          </td>
        </tr>
      `)
    }

    listEl.innerHTML =
      rows.length > 0
        ? `<table class="data-table"><thead><tr><th>规则</th><th>状态</th><th style="text-align:right">操作</th></tr></thead><tbody>${rows.join('')}</tbody></table>`
        : `<div class="callout">暂无端口转发规则，可在下方快速添加本地 (-L) / 远程 (-R) / 动态 SOCKS5 (-D) 转发。</div>`

    listEl.querySelectorAll<HTMLButtonElement>('[data-pf-stop]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const res = await rpc('forward.stop', { sessionId: session.sessionId, forwardId: btn.dataset.pfStop! })
          state.portForwards = res.forwards
          renderContent(backdrop)
          actions.refreshUI()
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err), 'error')
        }
      })
    })

    listEl.querySelectorAll<HTMLButtonElement>('[data-pf-start-saved]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        const cfg = savedConfigs.find((f) => f.id === btn.dataset.pfStartSaved)
        if (!cfg) return
        try {
          const res = await rpc('forward.start', { sessionId: session.sessionId, config: cfg })
          state.portForwards = res.forwards
          renderContent(backdrop)
          actions.refreshUI()
          showToast(`已启动转发：${cfg.name}`, 'success')
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err), 'error')
        }
      })
    })

    listEl.querySelectorAll<HTMLButtonElement>('[data-pf-remove-saved]').forEach((btn) => {
      btn.addEventListener('click', async () => {
        try {
          const res = await rpc('forward.removeConfig', {
            serverId: session.serverId,
            forwardId: btn.dataset.pfRemoveSaved!
          })
          actions.onServersChanged(res.servers)
          renderContent(backdrop)
        } catch (err) {
          showToast(err instanceof Error ? err.message : String(err), 'error')
        }
      })
    })
  }

  const { backdrop } = mountModal(
    `
    <div class="modal-header">
      <span>端口转发管理 · ${escapeHtml(session.serverName)}</span>
      <button class="btn btn-ghost btn-icon" data-modal-close>✕</button>
    </div>
    <div class="modal-body">
      <div data-pf-list></div>
      <div class="form-grid" style="padding-top:6px;border-top:1px solid var(--border)">
        <div class="form-row">
          <label class="form-label">规则名称</label>
          <input class="input" name="pfName" placeholder="例如：MySQL 隧道" />
        </div>
        <div class="form-row">
          <label class="form-label">转发类型</label>
          <select class="select" name="pfType">
            <option value="local">本地端口转发 (-L)</option>
            <option value="remote">远程端口转发 (-R)</option>
            <option value="dynamic">动态 SOCKS5 代理 (-D)</option>
          </select>
        </div>
        <div class="form-row">
          <label class="form-label">监听地址</label>
          <input class="input" name="bindHost" value="127.0.0.1" />
        </div>
        <div class="form-row">
          <label class="form-label">监听端口</label>
          <input class="input" name="bindPort" type="number" min="1" max="65535" placeholder="例如 13306" />
        </div>
        <div class="form-row" data-pf-target>
          <label class="form-label">目标地址</label>
          <input class="input" name="targetHost" value="127.0.0.1" />
        </div>
        <div class="form-row" data-pf-target>
          <label class="form-label">目标端口</label>
          <input class="input" name="targetPort" type="number" min="1" max="65535" placeholder="例如 3306" />
        </div>
        <div class="form-row full">
          <label class="checkbox-row">
            <input type="checkbox" name="persistToServer" checked />
            <span>保存此规则到服务器配置（下次可一键启动）</span>
          </label>
        </div>
      </div>
    </div>
    <div class="modal-footer">
      <button class="btn btn-primary" data-pf-add>新建并立即启动转发</button>
      <div class="modal-footer-right">
        <button class="btn" data-modal-close>关闭</button>
      </div>
    </div>
    `,
    { wide: true }
  )

  renderContent(backdrop)

  const typeSel = backdrop.querySelector<HTMLSelectElement>('select[name="pfType"]')!
  const syncTarget = () => {
    const isDynamic = typeSel.value === 'dynamic'
    backdrop.querySelectorAll<HTMLElement>('[data-pf-target]').forEach((el) => {
      el.style.display = isDynamic ? 'none' : ''
    })
  }
  syncTarget()
  typeSel.addEventListener('change', syncTarget)

  backdrop.querySelector('[data-pf-add]')?.addEventListener('click', async () => {
    const type = typeSel.value as PortForwardType
    const bindHost = backdrop.querySelector<HTMLInputElement>('input[name="bindHost"]')!.value.trim() || '127.0.0.1'
    const bindPort = Number(backdrop.querySelector<HTMLInputElement>('input[name="bindPort"]')!.value)
    const targetHost = backdrop.querySelector<HTMLInputElement>('input[name="targetHost"]')!.value.trim() || '127.0.0.1'
    const targetPort = Number(backdrop.querySelector<HTMLInputElement>('input[name="targetPort"]')!.value)
    const nameInput = backdrop.querySelector<HTMLInputElement>('input[name="pfName"]')!.value.trim()
    const persistToServer = backdrop.querySelector<HTMLInputElement>('input[name="persistToServer"]')!.checked

    if (!Number.isInteger(bindPort) || bindPort < 1 || bindPort > 65535) {
      showToast('请输入有效的监听端口 (1-65535)', 'warning')
      return
    }
    if (type !== 'dynamic' && (!Number.isInteger(targetPort) || targetPort < 1 || targetPort > 65535)) {
      showToast('请输入有效的目标端口 (1-65535)', 'warning')
      return
    }

    const config: PortForwardConfig = {
      id: '',
      name: nameInput || (type === 'dynamic' ? `SOCKS5 :${bindPort}` : `${bindPort} → ${targetHost}:${targetPort}`),
      type,
      bindHost,
      bindPort,
      targetHost: type === 'dynamic' ? undefined : targetHost,
      targetPort: type === 'dynamic' ? undefined : targetPort
    }

    try {
      const res = await rpc('forward.start', { sessionId: session.sessionId, config, persistToServer })
      state.portForwards = res.forwards
      if (persistToServer) {
        const boot = await rpc('app.bootstrap')
        actions.onServersChanged(boot.servers)
      }
      renderContent(backdrop)
      actions.refreshUI()
      showToast(`端口转发「${config.name}」已启动`, 'success')
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error')
    }
  })
}

export function openChmodModal(remotePath: string, currentMode: number): Promise<number | null> {
  return new Promise((resolve) => {
    let resolved = false
    const finish = (val: number | null) => {
      if (resolved) return
      resolved = true
      close()
      resolve(val)
    }
    let mode = currentMode & 0o7777
    const bitRows = [
      { label: '所有者 (User)', bits: [0o400, 0o200, 0o100] },
      { label: '所属组 (Group)', bits: [0o040, 0o020, 0o010] },
      { label: '其他人 (Other)', bits: [0o004, 0o002, 0o001] }
    ]

    const { backdrop, close } = mountModal(
      `
      <div class="modal-header">
        <span>修改权限 (chmod)</span>
        <button class="btn btn-ghost btn-icon" data-modal-close>✕</button>
      </div>
      <div class="modal-body">
        <div class="code-block">${escapeHtml(remotePath)}</div>
        <div class="chmod-grid">
          <div></div><div><strong>读 (r)</strong></div><div><strong>写 (w)</strong></div><div><strong>执行 (x)</strong></div>
          ${bitRows
            .map(
              (r) => `
            <div>${r.label}</div>
            ${r.bits
              .map(
                (b) =>
                  `<label class="checkbox-row"><input type="checkbox" data-bit="${b}" ${(mode & b) !== 0 ? 'checked' : ''} /></label>`
              )
              .join('')}
          `
            )
            .join('')}
        </div>
        <div class="form-row">
          <label class="form-label">八进制权限值</label>
          <input class="input" data-octal value="${mode.toString(8).padStart(3, '0')}" style="font-family:var(--font-mono)" />
        </div>
      </div>
      <div class="modal-footer">
        <div class="modal-footer-right">
          <button class="btn" data-modal-close>取消</button>
          <button class="btn btn-primary" data-chmod-ok>应用权限</button>
        </div>
      </div>
      `,
      {
        onClose: () => {
          if (!resolved) {
            resolved = true
            resolve(null)
          }
        }
      }
    )

    const octalInput = backdrop.querySelector<HTMLInputElement>('[data-octal]')!
    const checkboxes = [...backdrop.querySelectorAll<HTMLInputElement>('[data-bit]')]

    const syncFromBoxes = () => {
      mode = checkboxes.reduce((acc, cb) => (cb.checked ? acc | Number(cb.dataset.bit) : acc), mode & 0o7000)
      octalInput.value = mode.toString(8).padStart(3, '0')
    }
    const syncFromOctal = () => {
      if (!/^[0-7]{1,4}$/.test(octalInput.value.trim())) return
      const parsed = Number.parseInt(octalInput.value.trim(), 8)
      if (!Number.isNaN(parsed) && parsed >= 0 && parsed <= 0o7777) {
        mode = parsed
        checkboxes.forEach((cb) => {
          cb.checked = (mode & Number(cb.dataset.bit)) !== 0
        })
      }
    }

    checkboxes.forEach((cb) => cb.addEventListener('change', syncFromBoxes))
    octalInput.addEventListener('input', syncFromOctal)
    backdrop.querySelector('[data-chmod-ok]')?.addEventListener('click', () => {
      if (!/^[0-7]{1,4}$/.test(octalInput.value.trim())) return showToast('请输入 1 到 4 位八进制权限值', 'warning')
      finish(mode)
    })
  })
}

export function openEditErrorModal(edit: EditSyncSession, actions: ModalActions, state?: PanelState): void {
  const isPerm = edit.status === 'permission_denied'
  const { backdrop, close } = mountModal(`
    <div class="modal-header">
      <span>${isPerm ? '权限不足 · 自动上传失败详情' : '自动上传失败详情'}</span>
      <button class="btn btn-ghost btn-icon" data-modal-close>✕</button>
    </div>
    <div class="modal-body">
      <div class="callout danger">
        <strong>${escapeHtml(edit.lastError || '上传失败')}</strong>
      </div>
      <div class="form-row">
        <label class="form-label">目标服务器与远程路径</label>
        <div class="code-block">${escapeHtml(edit.serverName)}:${escapeHtml(edit.remotePath)}</div>
      </div>
      <div class="form-row">
        <label class="form-label">本地已完整保留的副本路径（未删除）</label>
        <div class="code-block">${escapeHtml(edit.localPath)}</div>
      </div>
      ${
        edit.lastErrorDetail
          ? `<div class="form-row">
              <label class="form-label">原始错误代码 / 服务器返回</label>
              <div class="code-block">[${escapeHtml(edit.lastErrorCode || 'ERR')}] ${escapeHtml(edit.lastErrorDetail)}</div>
            </div>`
          : ''
      }
    </div>
    <div class="modal-footer">
      <button class="btn" data-save-copy>另存本地副本</button>
      <div class="modal-footer-right">
        <button class="btn" data-modal-close>关闭</button>
        <button class="btn btn-primary" data-retry-now>立即重试上传</button>
      </div>
    </div>
  `)

  backdrop.querySelector('[data-save-copy]')?.addEventListener('click', async () => {
    try {
      if (state) await saveEditCopyWithFallback(state, edit.editId)
      else await saveEditCopy(edit.editId)
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err), 'error')
    }
  })

  backdrop.querySelector('[data-retry-now]')?.addEventListener('click', async () => {
    close()
    await actions.onRetryEditUpload(edit.editId)
  })
}

export function openSettingsModal(state: PanelState, actions: ModalActions): void {
  const s = state.settings
  const { backdrop, close } = mountModal(
    `
    <div class="modal-header">
      <span>SSH 管理设置与已知主机</span>
      <button class="btn btn-ghost btn-icon" data-modal-close>✕</button>
    </div>
    <div class="modal-body">
      <div class="form-grid">
        <div class="form-row full">
          <label class="form-label">双击远程文件打开编辑器</label>
          <select class="select" name="editorMode">
            <option value="orca" ${s.editorMode === 'orca' ? 'selected' : ''}>Orca 内置编辑器（无工作区时自动回退系统编辑器）</option>
            <option value="system" ${s.editorMode === 'system' ? 'selected' : ''}>系统默认编辑器</option>
            <option value="vscode" ${s.editorMode === 'vscode' ? 'selected' : ''}>VS Code (code)</option>
            <option value="cursor" ${s.editorMode === 'cursor' ? 'selected' : ''}>Cursor (cursor)</option>
            <option value="custom" ${s.editorMode === 'custom' ? 'selected' : ''}>自定义外部编辑器命令</option>
          </select>
        </div>
        <div class="form-row full">
          <label class="form-label">自定义外部编辑器命令（支持 {path} 占位符）</label>
          <input class="input" name="customEditorCommand" value="${escapeHtml(s.customEditorCommand)}" placeholder="例如：/usr/local/bin/zed {path} 或 subl {path}" />
        </div>
        <div class="form-row">
          <label class="form-label">双击编辑大文件提醒阈值 (MB)</label>
          <input class="input" name="editMaxFileSizeMB" type="number" min="1" max="500" value="${s.editMaxFileSizeMB}" />
        </div>
        <div class="form-row">
          <label class="form-label">主机密钥校验策略</label>
          <select class="select" name="hostKeyPolicy">
            <option value="ask" ${s.hostKeyPolicy === 'ask' ? 'selected' : ''}>每次未知主机弹窗确认</option>
            <option value="accept-new" ${s.hostKeyPolicy === 'accept-new' ? 'selected' : ''}>首次自动信任，仅变更告警</option>
          </select>
        </div>
        <div class="form-row full">
          <label class="form-label">默认本地下载目录</label>
          <div class="inline-input-row">
            <input class="input" name="defaultDownloadDir" value="${escapeHtml(s.defaultDownloadDir)}" placeholder="~/Downloads/ssh-manager" />
            <button type="button" class="btn" data-pick-dl-dir>选择目录</button>
          </div>
        </div>
        <div class="form-row">
          <label class="form-label">默认心跳间隔 (秒)</label>
          <input class="input" name="defaultKeepaliveSec" type="number" min="0" max="600" value="${s.defaultKeepaliveSec}" />
        </div>
        <div class="form-row">
          <label class="form-label">默认连接超时 (秒)</label>
          <input class="input" name="defaultTimeoutSec" type="number" min="3" max="120" value="${s.defaultTimeoutSec}" />
        </div>
        <div class="form-row full">
          <label class="checkbox-row">
            <input type="checkbox" name="showHiddenFiles" ${s.showHiddenFiles ? 'checked' : ''} />
            <span>SFTP 默认显示隐藏文件（以 . 开头）</span>
          </label>
        </div>
        <div class="form-row full">
          <label class="checkbox-row">
            <input type="checkbox" name="notifyOnAutoUpload" ${s.notifyOnAutoUpload ? 'checked' : ''} />
            <span>保存并自动上传成功时弹出桌面通知（权限不足或失败时始终通知）</span>
          </label>
        </div>
      </div>

      <div style="border-top:1px solid var(--border);padding-top:10px">
        <div class="form-label" style="margin-bottom:6px">已知主机指纹 (Known Hosts · ${state.knownHosts.length})</div>
        <div data-kh-list style="max-height:160px;overflow:auto;border:1px solid var(--border);border-radius:var(--radius)">
          ${
            state.knownHosts.length === 0
              ? '<div class="empty-state" style="padding:12px">暂无已记录的主机指纹</div>'
              : `<table class="data-table">
                  <thead><tr><th>主机</th><th>SHA256 指纹</th><th></th></tr></thead>
                  <tbody>
                    ${state.knownHosts
                      .map(
                        (kh) => `
                      <tr>
                        <td style="font-family:var(--font-mono)">${escapeHtml(kh.hostPort)}</td>
                        <td style="font-family:var(--font-mono);font-size:10.5px">${escapeHtml(kh.fingerprint)}</td>
                        <td style="text-align:right"><button class="btn btn-xs btn-ghost" data-kh-del="${escapeHtml(kh.hostPort)}">移除</button></td>
                      </tr>
                    `
                      )
                      .join('')}
                  </tbody>
                </table>`
          }
        </div>
      </div>
    </div>
    <div class="modal-footer">
      <div class="form-hint">凭据保护状态：${state.secretsProtection === 'os-keyring' ? '系统密钥链加密' : '密钥链不可用'}</div>
      <div class="modal-footer-right">
        <button class="btn" data-modal-close>取消</button>
        <button class="btn btn-primary" data-save-settings>保存设置</button>
      </div>
    </div>
    `,
    { wide: true }
  )

  backdrop.querySelector('[data-pick-dl-dir]')?.addEventListener('click', async () => {
    const res = await rpc('local.pickFolder', { title: '选择默认本地下载目录' }).catch(reportError)
    if (!res) return
    const input = backdrop.querySelector<HTMLInputElement>('input[name="defaultDownloadDir"]')!
    if (res.error || res.fallbackRequired) {
      input.focus()
      if (!input.value.trim()) input.value = res.defaultDir || '~/Downloads'
      input.select()
      showToast('系统文件选择框不可用，请直接在此输入目录路径', 'warning', 4600)
    } else if (!res.cancelled && res.path) {
      input.value = res.path
    }
  })

  backdrop.querySelectorAll<HTMLButtonElement>('[data-kh-del]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const hostPort = btn.dataset.khDel!
      try {
        const res = await rpc('knownHosts.remove', { hostPort })
        state.knownHosts = res.knownHosts
        btn.closest('tr')?.remove()
        showToast(`已移除主机指纹：${hostPort}`, 'success')
      } catch (err) {
        showToast(err instanceof Error ? err.message : String(err), 'error')
      }
    })
  })

  bindSave(backdrop, '[data-save-settings]', async () => {
    const updated = await rpc('settings.update', {
      editorMode: backdrop.querySelector<HTMLSelectElement>('select[name="editorMode"]')!.value as SshPluginSettings['editorMode'],
      customEditorCommand: backdrop.querySelector<HTMLInputElement>('input[name="customEditorCommand"]')!.value.trim(),
      editMaxFileSizeMB: Number(backdrop.querySelector<HTMLInputElement>('input[name="editMaxFileSizeMB"]')!.value || 10),
      defaultDownloadDir: backdrop.querySelector<HTMLInputElement>('input[name="defaultDownloadDir"]')!.value.trim(),
      defaultKeepaliveSec: Number(backdrop.querySelector<HTMLInputElement>('input[name="defaultKeepaliveSec"]')!.value || 15),
      defaultTimeoutSec: Number(backdrop.querySelector<HTMLInputElement>('input[name="defaultTimeoutSec"]')!.value || 15),
      hostKeyPolicy: backdrop.querySelector<HTMLSelectElement>('select[name="hostKeyPolicy"]')!.value as SshPluginSettings['hostKeyPolicy'],
      showHiddenFiles: backdrop.querySelector<HTMLInputElement>('input[name="showHiddenFiles"]')!.checked,
      notifyOnAutoUpload: backdrop.querySelector<HTMLInputElement>('input[name="notifyOnAutoUpload"]')!.checked
    })
    actions.onSettingsChanged(updated)
    showToast('设置已保存', 'success')
    close()
  })
}
