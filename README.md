# SSH 管理 (`ssh-manager`) — 维护增强版

> 本项目基于原作者 [chimf/orca-plugin-ssh-manager](https://github.com/chimf/orca-plugin-ssh-manager)（MIT License）维护增强，完整保留原 [LICENSE](LICENSE) 与原作者版权声明；不对上游仓库发起修改或提交外部 PR。

在 Orca IDE（1.4.291 及以上版本）中管理多组 SSH 主机、交互式终端与 SFTP 文件管理，并保留普通文本文件双击编辑保存自动回传能力。界面语言为简体中文。

![主机分组与快速连接（示例数据）](screenshots/workspace.png)

## 本分支新增修复与功能

相比上游 `v1.0.0`（`ac1dd00`），本分支在**零新增权限**（`orca-plugin.json` 与原版完全一致）的前提下新增以下两项改进：

1. **Linux 图形环境自动探测与无弹窗路径输入兜底**
   - 当插件 worker 运行在精简白名单环境（保留 `XDG_RUNTIME_DIR`，缺失 `DISPLAY`/`WAYLAND_DISPLAY`）时，仅在缺变量情况下自动探测直属 `/run/user/<uid>/wayland-*`（忽略嵌套 headless 子目录）与 `/tmp/.X11-unix/X*`，优先使用真实桌面 Wayland socket，避免误连 headless `X0`。
   - 原生选择器按 `zenity` → `kdialog` 顺序回退，准确区分「用户取消」与「无法连接显示/工具缺失」。
   - 当图形弹窗仍不可用时，不再报错中断：下载、编辑副本另存、上传文件/文件夹自动回退到**面板内联路径输入弹窗**（下载默认预填 `~/Downloads` 或上次成功目录，提交前校验绝对/`~/` 路径、存在、非符号链接且可写；上传支持每行一个路径或一键改用浏览器选择；私钥与设置页按钮回退聚焦输入框提示）。

2. **媒体/PDF 双击系统默认程序打开与下载队列快捷操作**
   - 文件列表双击以下 **17 种** 扩展名（大小写不敏感）或点击「开」按钮时，改走系统默认程序打开，不进入文本编辑器，也不挂载自动回传监听：
     - 视频：`.mp4` `.mov` `.mkv` `.webm` `.avi` `.m4v`
     - 音频：`.mp3` `.wav` `.m4a` `.ogg` `.flac`
     - 图片：`.png` `.jpg` `.jpeg` `.webp` `.gif`
     - 文档：`.pdf`
   - 文件按 `serverId` 与路径哈希隔离缓存至 `~/.orca-ssh-manager/media-cache/`，远端 `size + mtime` 未变化时直接复用缓存；统一使用 `spawn` 参数数组（Linux `xdg-open` 复用 GUI 环境探测并 `detached`/`unref`、macOS `/usr/bin/open`、Windows `explorer.exe`），严禁 shell 拼接命令，拒绝符号链接并防路径穿越。
   - **传输队列**中已完成的下载任务支持**双击条目**或点击「**打开**」「**目录**」按钮，由 worker 按 `transferId` 查表校验本地文件/目录存在且非符号链接后再调起系统程序。

![文件管理与交互式终端（示例数据）](screenshots/files.png)

## 原有功能概览

- **SSH 主机与分组管理**：多级分组树、搜索与标签筛选、收藏置顶、导入本机 `~/.ssh/config`、密码/私钥/SSH Agent/MFA 四种认证、跳板机、主机指纹校验（Known Hosts）、端口转发（`-L`/`-R`/`-D`）、KeepAlive 与重连；凭据仅通过 Orca `secrets:own` 加密存储。
- **交互式 SSH 终端**：内嵌本地打包的 `xterm.js`，支持多会话标签页、自动主题适配、滚动回放与一键在 Orca 原生终端打开。
- **SFTP 文件管理**：面包屑与手动跳转、隐藏文件切换、新建/重命名/删除/权限修改、单文件及整文件夹递归上传/下载、拖拽上传与传输队列。
- **普通文本双击编辑自动回传**：下载至隔离缓存并用 Orca 内置或外部编辑器打开，兼容原子保存监听自动上传；遇权限不足或断线时保留本地副本并提供重试与另存。

## 权限说明

插件以 `trusted-worker` 模式运行，**无任何额外权限申请**，与上游原版 `chimf.ssh-manager` 1.0.0 权限清单完全一致：`storage:own`、`secrets:own`、`settings:own`、`notifications:show`、`workspace:read`、`workspace:write`、`terminal:send`。

## 本地加载、构建测试与回滚

将 `<repo-path>` 替换为本仓库在本地的绝对路径：

```bash
# 1. 校验并查看审批指纹（不自动授权）
orca plugin validate <repo-path> --json
orca plugin dev load <repo-path> --json

# 2. 核对权限清单无误后，使用 Orca 返回的指纹审批加载（开发键为 local.ssh-manager）
orca plugin dev load <repo-path> --json --approve <fingerprint>

# 3. 后续零新增权限修改可免重审热重载
orca plugin dev reload <repo-path> --json
```

提示：本地开发目录加载的插件键为 `local.ssh-manager`，与市场原版 `chimf.ssh-manager` 彼此独立且共用快捷键 `Mod+Shift+S`，建议验收时仅启用其一（可在 Orca 或通过 `orca plugin disable chimf.ssh-manager` 停用原版）。

### 开发构建与测试

```bash
cd <repo-path>
npm ci --ignore-scripts
orca plugin types . --json
npm run typecheck
npm run build:clean
orca plugin validate . --json
orca plugin inspect . --json
orca plugin test . --json
```

### 回滚 / 切回市场原版

```bash
# 卸载本地开发版并恢复市场原版
orca plugin dev unload <repo-path>
orca plugin enable chimf.ssh-manager
```

## 许可与致谢

- 上游原项目：[chimf/orca-plugin-ssh-manager](https://github.com/chimf/orca-plugin-ssh-manager)（Copyright (c) 2026 SSH Manager contributors）
- 本仓库遵循 [MIT License](LICENSE) 发布；打包依赖许可见 [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt)。
