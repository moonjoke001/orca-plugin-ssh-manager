import {
  DEFAULT_SETTINGS,
  type BootstrapState,
  type EditSyncSession,
  type KnownHostEntry,
  type PortForwardRuntime,
  type SftpEntry,
  type SshGroup,
  type SshPluginSettings,
  type SshServerProfile,
  type SshSessionInfo,
  type TransferTask
} from '../shared/types.ts'

export interface UploadAlertItem {
  editId: string
  fileName: string
  remotePath: string
  serverName: string
  localPath: string
  isPermissionDenied: boolean
  message: string
  detail?: string
}

export interface PanelState {
  ready: boolean
  platform: string
  secretsProtection: 'os-keyring' | 'unavailable'
  theme: 'light' | 'dark'
  leftCollapsed: boolean
  leftWidth: number
  leftTab: 'servers' | 'sftp'
  subPaneTab: 'edits' | 'transfers' | 'none'

  // Inventory
  groups: SshGroup[]
  servers: SshServerProfile[]
  knownHosts: KnownHostEntry[]
  settings: SshPluginSettings
  searchQuery: string
  selectedTag: string | null

  // Sessions & Terminals
  sessions: SshSessionInfo[]
  activeSessionId: string | null

  // SFTP
  sftpSessionId: string | null
  sftpCwd: string
  sftpEntries: SftpEntry[]
  sftpLoading: boolean
  sftpError: string | null
  sftpFilter: string
  sftpShowHidden: boolean
  sftpSelectedPath: string | null
  sftpEditingPath: boolean

  // Transfers, Edits, Port Forwards
  transfers: TransferTask[]
  editSessions: EditSyncSession[]
  uploadAlerts: UploadAlertItem[]
  portForwards: PortForwardRuntime[]
  lastLocalDownloadDir: string | null
  lastLocalUploadDir: string | null
}

export function createInitialState(): PanelState {
  return {
    ready: false,
    platform: 'darwin',
    secretsProtection: 'os-keyring',
    theme: document.documentElement.classList.contains('light') ? 'light' : 'dark',
    leftCollapsed: false,
    leftWidth: 300,
    leftTab: 'servers',
    subPaneTab: 'edits',

    groups: [],
    servers: [],
    knownHosts: [],
    settings: { ...DEFAULT_SETTINGS },
    searchQuery: '',
    selectedTag: null,

    sessions: [],
    activeSessionId: null,

    sftpSessionId: null,
    sftpCwd: '/',
    sftpEntries: [],
    sftpLoading: false,
    sftpError: null,
    sftpFilter: '',
    sftpShowHidden: false,
    sftpSelectedPath: null,
    sftpEditingPath: false,

    transfers: [],
    editSessions: [],
    uploadAlerts: [],
    portForwards: [],
    lastLocalDownloadDir: null,
    lastLocalUploadDir: null
  }
}

export function applyBootstrap(state: PanelState, data: BootstrapState): void {
  state.ready = true
  state.platform = data.platform
  state.secretsProtection = data.secretsProtection
  state.groups = data.groups
  state.servers = data.servers
  state.knownHosts = data.knownHosts
  state.sessions = data.sessions
  state.transfers = data.transfers
  state.editSessions = data.editSessions
  state.portForwards = data.portForwards
  state.settings = data.settings
  state.sftpShowHidden = data.settings.showHiddenFiles

  // Restore any failed/permission-denied edit alerts
  state.uploadAlerts = data.editSessions
    .filter((e) => e.status === 'permission_denied' || e.status === 'error')
    .map((e) => ({
      editId: e.editId,
      fileName: e.fileName,
      remotePath: e.remotePath,
      serverName: e.serverName,
      localPath: e.localPath,
      isPermissionDenied: e.status === 'permission_denied',
      message: e.lastError || '自动上传失败',
      detail: e.lastErrorDetail
    }))

  if (!state.activeSessionId && data.sessions.length > 0) {
    state.activeSessionId = data.sessions[0].sessionId
    state.sftpSessionId = data.sessions[0].sessionId
    state.sftpCwd = data.sessions[0].cwd || '/'
  }
}
