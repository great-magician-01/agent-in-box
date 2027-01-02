# 存储与备份指南

> 适用版本：0.1.0 阶段 13 代码与自动化构建（Linux/Windows Guest）
> **本轮变更**：存储迁移统一校验 realpath 与符号链接；收件箱增加安装级总容量配额；
> 回滚快照覆盖全部运行时组件并带 SHA-256 清单，恢复前先整体校验。

## 1. 目录布局

小体积配置保存在 OS 配置目录；大文件位于用户选择的数据根目录：

```text
<data-root>/
  images/          已校验的镜像和基础盘
  downloads/       镜像/更新下载缓存，可清理
  vms/<vm-id>/     每台 VM 的覆盖盘、令牌和运行记录
  snapshots/<vm-id>/  整机快照元数据/数据
  artifacts/       任务产物；回传文件位于 tasks/<task-id>/<sha256>/<原始文件名>，下载暂存于 .staging/（失败/取消自动清理）
  archives/        Worker 归档引用（JSONL 等）
  inbox/           文件投递上传内容；未结束任务的附件保留用于执行，失败的阻塞/终态任务可释放配额；字节删除失败会持续重试
  remote-downloads/ SSH 远程目标 pull_file 下载与审计文件（<taskId>/<transferId>-<文件名>）
  backups/         数据库迁移前备份（pre-migration-*.sqlite）
  tools/qemu/      应用托管的 QEMU 工具链（按版本目录）
  agent-in-box.sqlite
  provisioning.key 仅宿主可读的 cloud-init provisioning HMAC 密钥（0600）
```

配置文件位置：

- Windows：`%APPDATA%\AgentInBox\app-config.json`
- Linux：`~/.config/agent-in-box/app-config.json`
- macOS：`~/Library/Application Support/AgentInBox/app-config.json`

`AGENT_IN_BOX_CONFIG_DIR` 可覆盖配置目录；`AGENT_IN_BOX_DATA_ROOT` 可强制锁定数据根。环境变量锁定时，首次向导和存储迁移不能修改路径。

### SSH 凭据主密钥与远端状态位置

- `ssh-credentials.key`：SSH 连接档案密码/私钥/口令的 AES-256-GCM 主密钥文件，默认位于 **OS 配置目录**（`%APPDATA%\AgentInBox\ssh-credentials.key` 或 `~/.config/agent-in-box/ssh-credentials.key`），**不在数据根内**。可用 `AGENT_IN_BOX_SSH_MASTER_KEY_FILE` 覆盖路径。
  - 权限：POSIX 下必须是非符号链接普通文件且权限为 `0600`（任何 group/other 权限位都会被拒绝读取）；首次使用以排他原子方式生成 32 字节随机密钥。
  - **备份与迁移的关键边界**：SQLite 迁移前备份（`backups/pre-migration-*.sqlite`）、Electron 更新备份、以及仅复制数据根的目录备份都**不包含** `ssh-credentials.key`。如果把数据根迁移/恢复到另一台机器而没带原主密钥，数据库里的 SSH 凭据密文将无法解密（报错后需在档案页重新输入密码/私钥；主机密钥指纹记录、任务、Trace 不受影响）。请像保管密钥库一样单独备份该文件，并确保恢复后权限仍为 `0600`。
  - 同一台机器上迁移数据根（`app-config.json` 改路径）不影响 `ssh-credentials.key`，因为两者同在配置目录、不随数据根移动。
- SSH 目标的本地 `vms/<targetId>/` 目录**不包含 qcow2 覆盖盘或快照**，只保存 `0700` 权限保护的本地 Worker RPC token 副本等小型状态；删除 SSH 目标只清理本地该目录，**绝不删除远端机器上的文件**。
- 远端机器上的运行时与状态默认位于远端 `<登录HOME>/.agent-in-box/`（或目标配置的 `remoteRuntimeRoot`）：`bundles/<bundleSha256>/` 存放按哈希隔离的运行时包，`sessions/` 存放远端 Pi 会话，`logs/` 存放本地滚动的 Supervisor/Worker 日志（0600，单文件 10 MiB 滚动 `.1`/`.2`），`supervisor.json`、`status.json`、`rpc-token` 均为 `0600`。这些文件由远端 Supervisor 管理，不会自动同步回宿主，也不会因“停止目标”或“删除目标”被远端删除；如需彻底清理远端，请人工 SSH 上去删除对应目录（删除前自行核对路径）。

## 2. 选择数据根

1. 优先选择非系统盘，避免系统盘空间压力和权限问题。
2. Windows 路径尽量短、使用 ASCII，避免过长的 Unicode 路径；存储页会提示大于 180 字符的路径。
3. 预留空间：Linux 镜像、覆盖盘、快照、任务产物和下载缓存会同时占用空间。
4. 存储页显示 Host Reserve、分类占用、可用空间和低空间警告。

## 3. 迁移数据根

- 迁移在存储锁保护下进行；同一数据根只能有一个迁移/清理操作。
- 逐文件复制并校验 SHA-256；SQLite 使用在线备份并执行 `integrity_check`；可选 `qemu-img check`。
- 全部成功后才原子更新 `app-config.json`；任何失败都保留旧配置和旧目录。
- 迁移成功需要重启本地服务。旧目录**不会自动删除**，确认新目录可用后由用户自行清理。
- 迁移后检查 qcow2 backing file 路径；当前会校验镜像并提示旧路径引用，不会自动重写。
- 迁移是单次 HTTP 请求并持有存储锁，不提供流式进度事件。
- **本轮范围说明**：`tools/qemu/` 与 `provisioning.key` 是新增的运行时数据；本次明确不修改存储迁移实现，因此它们没有被加入迁移类别。需要迁移现有数据根时仍按原迁移行为执行，并在迁移后重新安装/选择 QEMU。

## 4. 数据库备份与恢复

### 自动迁移前备份

- 控制平面启动时，如果检测到旧数据库存在待应用 Schema Migration，会先创建 SQLite 在线备份。
- 备份文件：`backups/pre-migration-<时间>-<from>-to-<to>.sqlite`。
- 备份先写 `.partial`，执行 `PRAGMA integrity_check` 后 rename；同时写入 `<file>.sha256`。
- 默认保留 5 份，`AGENT_IN_BOX_MIGRATION_BACKUP_KEEP` 可设置 1～50。
- 备份创建/校验/校验和写入失败会阻止启动，不允许无备份迁移。

### 手动恢复

控制平面停止后：

1. 选择要恢复的 `pre-migration-*.sqlite`，用 `.sha256` 校验文件；
2. 备份当前 `agent-in-box.sqlite`、`-wal`、`-shm`；
3. 将备份复制为 `agent-in-box.sqlite`，删除旧 `-wal`/`-shm`；
4. 启动控制平面；如果备份是旧 Schema，会再次执行迁移前备份和 Migration；
5. 检查项目、任务和 Worker 历史。

恢复会回退到备份时刻的数据；之后产生的任务/消息不会自动合并。不要把恢复共享 VM 快照当作单项目回滚。

## 5. 自动升级备份

- Electron 更新安装前会停止本地服务，备份 SQLite 主库/WAL/SHM 和已安装的 `app.asar`、`app.asar.unpacked`、`control-plane`、`web`。
- 更新成功启动后清除 pending；失败可在设置页回滚。
- 回滚恢复数据库和应用资源并重启应用。Windows 文件锁可能影响替换，需在干净安装环境验证。

## 6. 快照与项目备份

- 整机快照影响所有绑定项目；恢复前会列出受影响项目、活动任务和 Lease，并要求确认。
- 恢复整机快照要求 VM `stopped`、无活动任务和 Lease。
- 项目备份只备份绑定项目的 Guest 工作目录（tar.gz + SHA-256），与整机快照独立。
- SSH 远程目标不支持整机快照，也不支持上述基于 Guest Agent 的项目目录备份/恢复；在界面中隐藏对应入口，直接调用接口也会返回明确的不支持错误。SSH 目标的文件级保护依赖 Git、远端快照或你自己的备份机制。
- Guest 工作目录支持 Linux POSIX 路径和 Windows 盘符绝对路径（参考镜像默认使用 `C:\Users\aib\AgentInBox\workspace`）；路径类型必须与 VM OS 匹配，Windows 盘符根目录、UNC、NTFS 数据流和 `..` 会被拒绝。
- 恢复项目备份遇到共享目录、绑定变化、VM 停止或活动任务时会阻止；多 VM 绑定恢复不是跨 VM 原子操作。
- 项目备份拒绝符号链接、特殊文件和路径逃逸。
- 项目的「本机资料与交付目录」是用户自选的本机文件夹，位于应用数据根之外：不属于整机快照、项目备份或任何自动备份的范围，请用你自己的备份机制保护；删除项目或卸载应用都不会删除该文件夹。
- 绑定目录的默认隔离位置是目标工作区下的 `projects/<项目名>-<项目ID>`（Linux VM 为 `/home/aib-worker/workspace`，Windows VM 为 `C:\Users\aib\AgentInBox\workspace`，SSH 目标为其默认工作目录）。旧项目里已经显式设置的绑定目录保持原样，不会自动迁移；只有在项目「设置」里把某个绑定「恢复自动」后才会改用隔离目录。
- 保存交付文件时先写入同目录下的 `.aib-save-<随机串>.tmp`，再以原子改名（覆盖）或硬链接 / 复制（不覆盖）落位；进程被强制中断时可能残留这类临时文件，可以安全删除。

## 7. 清理与空间不足

- “清理下载缓存”只删除 `downloads/` 内容，不触碰镜像、VM、快照、产物、归档或数据库。
- Inbox 软删文件即使元数据仍被历史任务引用，字节删除失败也会在后台清理任务中持续重试；只有字节已删除、不再被任务引用且超过保留窗口的元数据行才会被删除。
- 存储页有可用空间警告；低于阈值时先清理缓存或迁移到更大磁盘。
- 手动删除数据根目录前确认 `.agent-in-box-data-root` 标记；卸载时默认保留数据，只有用户明确选择“删除数据”且目录带有标记才会清理。
- 备份目录会随迁移一起复制，便于升级后仍可回滚；如不需要可手动保留最近几份。
- 控制平面每 6 小时自动清理一次历史数据（启动 60 秒后首次），并把删除后的空闲页归还操作系统、截断 WAL；保留窗口和默认值见 `docs/10-long-running-performance-and-memory-risks.md` 第 11 节，可用 `AGENT_IN_BOX_RETENTION_DAYS`、`AGENT_IN_BOX_DEDUP_RETENTION_DAYS`、`AGENT_IN_BOX_IDEMPOTENCY_RETENTION_DAYS`、`AGENT_IN_BOX_BOT_RETENTION_DAYS` 调整。
- 聊天记录的保留时长在“设置 → 存储 → 数据保留”里修改（0 表示永久保留）；`AGENT_IN_BOX_CONVERSATION_RETENTION_DAYS` 设置时覆盖界面值。
- 旧数据库首次升级时会在控制平面监听后的后台维护（首次保留清理，约监听后 60 秒）做一次 `VACUUM` 以启用增量 vacuum；默认上限 256 MiB（`AGENT_IN_BOX_AUTO_VACUUM_MAX_MB` 可调整，0 表示禁用），大小按主库与 `-wal` 合计，超过上限、磁盘可用空间不足或无法读取可用空间时会跳过并记录警告，不影响启动。

## 8. 故障排查

- `SQLite 完整性` 或 `Schema Migration` 检查失败：停止服务，保留数据库和 `-wal`/`-shm`，从最新迁移前备份恢复。
- 空间不足：检查 `vms/` 覆盖盘、`downloads/` 缓存和 `snapshots/`；不要直接删除正在使用的 qcow2。
- 迁移失败：读取存储页错误和日志；旧目录/旧配置应仍可用，不要手动修改锁文件。
- 更新回滚失败：查看桌面日志和 `backups/`，在干净 Windows 环境复现文件锁问题。
