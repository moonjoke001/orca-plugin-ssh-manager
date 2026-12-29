import type {
  BootstrapState,
  EditOpenResult,
  EditSyncSession,
  KnownHostEntry,
  PortForwardConfig,
  PortForwardRuntime,
  SftpListResult,
  SshAuthPromptPayload,
  SshConfigImportCandidate,
  SshGroup,
  SshHostKeyPromptPayload,
  SshPluginSettings,
  SshServerInput,
  SshServerProfile,
  SshSessionInfo,
  SshTestResult,
  TransferTask
} from './types.ts'

export {}

declare module 'orca' {
  interface PluginRequests {
    // Bootstrap & Settings
    'app.bootstrap': { output: BootstrapState }
    'settings.update': { input: Partial<SshPluginSettings>; output: SshPluginSettings }

    // Groups CRUD
    'group.save': {
      input: { id?: string; name: string; parentId?: string | null; color?: string; collapsed?: boolean }
      output: { group: SshGroup; groups: SshGroup[] }
    }
    'group.delete': {
      input: { id: string; moveServersToGroupId?: string | null }
      output: { groups: SshGroup[]; servers: SshServerProfile[] }
    }
    'group.toggleCollapse': {
      input: { id: string; collapsed: boolean }
      output: { groups: SshGroup[] }
    }
    'group.setAllCollapsed': {
      input: { collapsed: boolean }
      output: { groups: SshGroup[] }
    }

    // Servers CRUD
    'server.save': {
      input: SshServerInput
      output: { server: SshServerProfile; servers: SshServerProfile[] }
    }
    'server.delete': {
      input: { id: string }
      output: { servers: SshServerProfile[] }
    }
    'server.moveGroup': {
      input: { serverId: string; groupId: string | null }
      output: { servers: SshServerProfile[] }
    }
    'server.toggleFavorite': {
      input: { serverId: string; favorite: boolean }
      output: { servers: SshServerProfile[] }
    }
    'server.duplicate': {
      input: { serverId: string }
      output: { server: SshServerProfile; servers: SshServerProfile[] }
    }
    'server.test': {
      input: { serverId?: string; config?: SshServerInput }
      output: SshTestResult
    }
    'server.openInOrcaTerminal': {
      input: { serverId: string }
      output: { opened: boolean; terminalId?: string; command: string; error?: string }
    }

    // ~/.ssh/config Import & Local Dialogs
    'sshConfig.scan': {
      input: { configPath?: string } | undefined
      output: { configPath: string; exists: boolean; candidates: SshConfigImportCandidate[] }
    }
    'sshConfig.import': {
      input: { candidates: SshConfigImportCandidate[]; groupId?: string | null; overwriteExisting?: boolean }
      output: { importedCount: number; skippedCount: number; servers: SshServerProfile[] }
    }
    'local.pickFiles': {
      input: { multiple?: boolean; title?: string; defaultDir?: string } | undefined
      output: { cancelled: boolean; paths: string[]; error?: string; fallbackRequired?: boolean; defaultDir?: string }
    }
    'local.pickFolder': {
      input: { title?: string; defaultDir?: string } | undefined
      output: { cancelled: boolean; path?: string; error?: string; fallbackRequired?: boolean; defaultDir?: string }
    }
    'local.pickKeyFile': {
      output: { cancelled: boolean; path?: string; error?: string; fallbackRequired?: boolean; defaultDir?: string }
    }
    'local.validatePath': {
      input: { path: string; kind: 'dir' | 'file' | 'filesOrFolders'; requireWritable?: boolean }
      output: { ok: boolean; resolvedPath?: string; error?: string }
    }

    // Known Hosts
    'knownHosts.remove': {
      input: { hostPort: string }
      output: { knownHosts: KnownHostEntry[] }
    }

    // Interactive Auth & Host Key Responses
    'ssh.auth.respond': {
      input: { promptId: string; answers: string[]; cancelled?: boolean }
      output: { ok: boolean }
    }
    'ssh.hostkey.respond': {
      input: { promptId: string; accepted: boolean }
      output: { ok: boolean }
    }

    // SSH Terminal Sessions
    'session.connect': {
      input: { serverId: string; cols?: number; rows?: number }
      output: { session: SshSessionInfo }
    }
    'session.disconnect': {
      input: { sessionId: string }
      output: { ok: boolean }
    }
    'session.reconnect': {
      input: { sessionId: string; cols?: number; rows?: number }
      output: { session: SshSessionInfo }
    }
    'session.attach': {
      input: { sessionId: string }
      output: { session: SshSessionInfo | null; scrollback: string; seq: number }
    }
    'terminal.write': {
      input: { sessionId: string; data: string }
      output: { ok: boolean }
    }
    'terminal.resize': {
      input: { sessionId: string; cols: number; rows: number }
      output: { ok: boolean }
    }

    // Port Forwarding
    'forward.list': {
      input: { sessionId?: string } | undefined
      output: { forwards: PortForwardRuntime[] }
    }
    'forward.start': {
      input: { sessionId: string; config: PortForwardConfig; persistToServer?: boolean }
      output: { forward: PortForwardRuntime; forwards: PortForwardRuntime[] }
    }
    'forward.stop': {
      input: { sessionId: string; forwardId: string }
      output: { forwards: PortForwardRuntime[] }
    }
    'forward.removeConfig': {
      input: { serverId: string; forwardId: string }
      output: { servers: SshServerProfile[] }
    }

    // SFTP File Operations
    'sftp.list': {
      input: { sessionId: string; path?: string; showHidden?: boolean }
      output: SftpListResult
    }
    'sftp.mkdir': {
      input: { sessionId: string; path: string }
      output: { ok: boolean; path: string }
    }
    'sftp.createFile': {
      input: { sessionId: string; path: string; content?: string }
      output: { ok: boolean; path: string }
    }
    'sftp.rename': {
      input: { sessionId: string; oldPath: string; newPath: string }
      output: { ok: boolean }
    }
    'sftp.delete': {
      input: { sessionId: string; path: string; isDirectory: boolean }
      output: { ok: boolean }
    }
    'sftp.chmod': {
      input: { sessionId: string; path: string; mode: number }
      output: { ok: boolean }
    }
    'sftp.uploadLocalPaths': {
      input: { sessionId: string; remoteDir: string; localPaths: string[] }
      output: { tasks: TransferTask[] }
    }
    'sftp.uploadInlineFiles': {
      input: {
        sessionId: string
        remoteDir: string
        files: { relativePath: string; contentBase64: string }[]
      }
      output: { task: TransferTask }
    }
    'sftp.downloadToLocal': {
      input: {
        sessionId: string
        remotePath: string
        isDirectory: boolean
        localDestDir?: string
        pickFolder?: boolean
        requireExistingWritableDir?: boolean
      }
      output: {
        cancelled?: boolean
        needsManualPath?: boolean
        defaultDir?: string
        error?: string
        task?: TransferTask
      }
    }

    // Transfer Queue
    'transfer.cancel': {
      input: { transferId: string }
      output: { ok: boolean }
    }
    'transfer.retry': {
      input: { transferId: string }
      output: { task: TransferTask }
    }
    'transfer.clearFinished': {
      output: { transfers: TransferTask[] }
    }
    'transfer.openLocal': {
      input: { transferId: string; revealInFolder?: boolean }
      output: { ok: boolean; openedPath: string; opener: string }
    }

    // Remote Media/Document Open via OS Default App (no edit-sync watcher)
    'media.openRemote': {
      input: { sessionId: string; remotePath: string }
      output: {
        navigatedDir?: string
        localPath?: string
        fileName?: string
        reusedCache?: boolean
        opener?: string
      }
    }

    // Remote File Double-Click Edit & Auto-Upload Sync
    'edit.openRemote': {
      input: { sessionId: string; remotePath: string; force?: boolean }
      output: EditOpenResult
    }
    'edit.retryUpload': {
      input: { editId: string }
      output: { editSession: EditSyncSession }
    }
    'edit.reopenLocal': {
      input: { editId: string }
      output: { ok: boolean; editorUsed: string; warning?: string }
    }
    'edit.saveLocalCopyTo': {
      input: { editId: string; destDir?: string; pickFolder?: boolean; requireExistingWritableDir?: boolean }
      output: {
        cancelled?: boolean
        needsManualPath?: boolean
        defaultDir?: string
        error?: string
        savedPath?: string
      }
    }
    'edit.close': {
      input: { editId: string; deleteCache?: boolean }
      output: { editSessions: EditSyncSession[] }
    }
  }

  interface PluginPanelEvents {
    'terminal.data': { sessionId: string; data: string; seq: number }
    'session.updated': { session: SshSessionInfo }
    'session.removed': { sessionId: string }
    'knownHosts.updated': { knownHosts: KnownHostEntry[] }
    'ssh.prompt.closed': { promptId: string }
    'ssh.auth.prompt': SshAuthPromptPayload
    'ssh.hostkey.prompt': SshHostKeyPromptPayload
    'transfer.updated': { task: TransferTask }
    'edit.session.updated': { editSession: EditSyncSession }
    'edit.upload.failed': {
      editSession: EditSyncSession
      isPermissionDenied: boolean
      message: string
      detail?: string
    }
    'forward.updated': { forwards: PortForwardRuntime[] }
    'settings.updated': { settings: SshPluginSettings }
  }
}
