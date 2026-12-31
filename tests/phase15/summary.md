# 阶段 15：SSH 远程主机执行目标验收记录

日期：2026-12-31

## 范围与结论

本轮新增 **SSH 远程 Linux 主机** 作为与本地 QEMU VM 并列的执行目标（`vm_instances.target_kind = 'ssh'`）：

- Worker Pi 进程运行在远端 Linux 主机，由远端用户态 Node Supervisor 托管（不依赖 systemd，不需要 root/sudo）。
- 支持命令与文件工作区（`bash`/`read`/`write`/`edit`/`ls`/`find`/`grep` 经宿主 Workspace Broker 代理回远端执行）、二进制上传/下载工具（`push_file`/`pull_file`）、远端产物回收与完成证据校验、`task_complete`、项目/任务/Worker 全生命周期、审批/通知/Trace/回放，以及交互式 SSH 终端与人工独占接管。
- 支持有/无 systemd 的 **Linux x86_64 + glibc**；musl/Alpine 与非 x86_64 在预检拒绝。
- “启动 / 停止”映射为连接 / 断开（不做电源开关机、休眠、快照、镜像、VNC 桌面 Computer Use 或项目目录备份），停止目标绝不关闭远端机器电源，删除目标绝不删除远端文件。
- 加密档案凭据（AES-256-GCM + 独立主密钥文件 `ssh-credentials.key`）、TOFU + `known_hosts`（含 `|1|` 哈希条目）与指纹变更拒绝绕过。

配套单元/集成测试、文件型 pre-026 数据库升级测试以及真实 OpenSSH 端到端 Smoke（`pnpm smoke:ssh`）见下方“复现”。详细安全边界见 [`security-matrix.md`](security-matrix.md)。

### 本轮实测结果（开发机 Windows + WSL 真实 OpenSSH）

- **`pnpm smoke:ssh:run`（WSL `mode`，连续两次全绿）**：8/8 项检查通过，结果文件 [`results/2026-12-30-smoke.json`](results/2026-12-30-smoke.json)（文件名为 UTC 日期，`ok: true`）。验证了真实临时 OpenSSH（独立 host key / `authorized_keys`）、TOFU 确认与 glibc 预检、83 MB 自包含运行时 SFTP 上传与远端哈希自检、远端用户态 Supervisor 与 `WorkerRpcServer` 启动、本地转发 + 两条反向隧道与 `workspace_broker` 握手、纯文本模型 Worker 在远端 Pi 中调用 `bash`/`write`（审批）与 `read`（免审）、`task_complete` 独立证据校验与 2 个产物回收到宿主 Artifacts 并可经 API 下载核对内容、模型请求只携带宿主 Model Broker 的 Provider Key、第二轮 `sleep 120` 在远端 Linux 进程表确认真实运行后，人工终端 PTY（输出、`ready`、`resize` 后 `stty size = 25 90`）接管将任务置为 `blocked`/`human_control_active`、远端 `sleep` 进程组被终止，关闭终端后 Lease 正常释放。
- **全工作区 TypeScript 测试与 Go 测试**：`pnpm test:workspace` 与 `pnpm test:go` 通过（含 control-plane 75 个测试文件、503 passed / 4 skipped，以及新增的 `ssh-*` 系列、`workspace-execution.test.ts` 与 `ssh-migration.test.ts`）。
- **真实冒烟中发现并修复的集成缺陷**：
  1. ssh2 SFTP `WriteStream` 在 Node 24 下不触发 `finish`（`_final` 内先 `destroy()` 且 `emitClose=false`）导致 83 MB 上传完成后永久等待：改为等待远端 `SSH_FXP_CLOSE` 确认后的 `close` 事件（`sftpWriteStreamClosed`），并以复刻 ssh2 状态机的单元测试防回归。
  2. SFTP v3 标准 `SSH_FXP_RENAME` 在 OpenSSH 上拒绝覆盖已存在文件（第二次写 `rpc-token` 及覆盖写远端文件返回 `Failure`）：`sftpRename` 优先使用 `posix-rename@openssh.com` 扩展实现真正原子覆盖，仅在不支持扩展的服务器回退 `lstat`+条件 `unlink`+`rename`，且原子扩展返回真实错误时绝不 `unlink` 目标。
  3. 人工接管先 `abortTarget` 再查/阻塞任务存在与回合结束的竞态，且 `.catch(() => undefined)` 静默吞掉错误：改为先落 `human_control_active` 阻塞与 `finishExecution`（带 warn 日志、不阻塞终端打开）再中止远端进程（Worker 回合结束守卫只迁移 `running`/`waiting_approval` 任务，不覆盖已 `blocked` 状态）。
  4. 冒烟 mock 原先按整段会话统计 `role === 'tool'` 消息数，导致同 Worker 第二个任务误判轮次；以及 `sleep 120` 传 `timeout: 180` 超过档案默认 `execTimeoutMs=120s` 被 Broker 在审批前拒绝：修正 mock 按最后一条 `user` 消息之后统计，并在冒烟档案显式设置 `execTimeoutMs: 300000`。

## 已自动化验证内容

1. **领域与命令分类**（`packages/domain/src/ssh.test.ts`）：
   - `classifyShellCommand` 对引号、转义、重定向、管道、`$()`、反引号、`./ls` 相对二进制、环境变量前缀、`find -exec/-delete`、`git -c` 与可写子命令、`systemctl` 写子命令、`journalctl --vacuum`、`date -s` 等保守判为 `mutating`，只对明确只读形式判为 `read_only`；`normalizeSshHost` 拒绝 URL scheme / `@` / 空白 / 端口注入；`isSafePosixRootPath` 拒绝 `/` 与 `..`。
2. **加密与主机密钥信任**（`ssh-credential-cipher.test.ts`、`ssh-trust.test.ts`）：
   - AES-256-GCM 密文格式 `v1.<iv>.<tag>.<ct>`、AAD 绑定 `profileId` 与字段名（跨档案/跨字段解密失败），主密钥 0600 与符号链接拒绝；
   - DB 钉住指纹优先、OpenSSH `known_hosts`（含 `|1|` HMAC-SHA1 哈希条目）匹配、TOFU challenge 一次性使用与 5 分钟有效期、指纹不匹配返回 `ssh_host_key_mismatch` 且不签发 challenge。
3. **Profile 与目标地址安全**（`ssh-profile.service.test.ts`、单元覆盖 `resolveSshTargetAddresses`）：
   - 凭据 `undefined` 保留 / `null` 清除 / 字符串替换语义、API 视图只有 `hasPassword/hasPrivateKey/hasPassphrase`；
   - 允许公网/RFC1918/CGNAT/ULA/显式回环，拒绝 `169.254/16`（云 metadata）、`fe80::/10`、组播与保留段。
4. **真实 SSH 协议线集成**（`ssh-wire.test.ts`，本机 loopback 上运行真实 `ssh2.Server`）：
   - TOFU 409 -> challenge 确认 -> exec stdout/stderr/退出码 7 返回 -> 错误密码返回脱敏且不含秘密明文的错误 -> 同一 host:port 密钥轮换报 `ssh_host_key_mismatch`（无 challengeId）-> 删除 pin 后重新 TOFU 连接成功。
5. **Workspace Broker 与执行闭环**（`workspace-execution.test.ts`）：
   - `audience='workspace'` 与 `'cua'` 令牌互不可混用，HTTP Broker 对 CUA 令牌返回 401、对 `Origin` 头返回 403；
   - 只读文件操作不产生 `cua_actions` 行，只读命令自动执行、变更命令/写文件走审批、拒绝的审批绝不执行；
   - `readOnly` 在 `none` 模式下仍阻断变更；`edit` CAS 冲突拒绝；客户端中止/任务取消清理 `pending_approval` 行与审批记录；
   - `abortTarget` 中止挂起的远端 bash；`task_complete` 拒绝伪造哈希与截图证据、通过真实校验并落位 Artifacts（`requestId` 幂等）；
   - `push_file` 只允许同项目 Inbox/任务附件，`pull_file` 写入宿主受管目录并登记。
6. **数据库 026 迁移**（`migrations.test.ts`、`ssh-migration.test.ts`）：
   - 新库幂等与外键开启；在真实临时文件 + WAL 数据库上先跑 001～025 建立 `image_id NOT NULL` 且无 `target_kind` 的 pre-026 库并写入 VM、绑定、Worker、Task、Lease、`cua_tokens` 子表，冷重开、做 pre-migration 在线备份后执行 026：
     - `PRAGMA foreign_keys` 恢复为 1，`PRAGMA foreign_key_check` 为空，所有子表 DDL 仍引用 `vm_instances`；
     - `ON DELETE RESTRICT` 对绑定/Worker/Task 与 `images` 双向生效，孤儿 Lease 插入被拒；
     - SSH 目标允许 `image_id = null`，档案删除 `profile_id` 置 NULL（目标保留），目标删除级联清理 `ssh_target_configs` 与 `vm_leases`；
     - 迁移前备份不含 SSH 新表；迁移后再次关闭并重开文件库数据与约束完整。
7. **Web 与打包检查**：
   - `apps/web/src/routes.test.ts` 覆盖 `#/settings/ssh` 路由解析；前端构建后 `check:bundle` 验证 `SshTerminal.js` 独立懒加载预算；
   - `package:control-plane` 检查部署目录内 `ssh2` 可加载且不含原生 `.node` 编译依赖。
8. **真实 OpenSSH 端到端 Smoke**（`scripts/smoke-ssh-target.mts`，`pnpm smoke:ssh`）：
   - Windows 默认在 WSL 内、Linux 在宿主机（非 root 用 `sudo -n`）启动隔离的临时 `sshd`（自定义端口、专用 host key 与 `authorized_keys`），只对本机回环或本机 WSL 地址可达。
   - 完整断言链路：TOFU 确认与 glibc 预检 -> SSH 目标创建与 `suspend`/快照接口拒绝 -> `/vms/:id/start` 上传 83 MB 运行时包、启动远端 Supervisor 与 `WorkerRpcServer`、隧道握手健康 -> 纯文本模型 Worker 在远端 Pi 内依次调用 `bash`（审批）、`write`（审批）、`read`（自动）、`task_complete` 证据校验与 2 个 Artifacts 回收 -> 任务 `completed` 且远端文件内容/产物下载内容哈希一致、Trace 含 `bash` 与 `write` -> 上游模型请求只带 Model Broker 持有的 Provider 凭据 -> 第二轮 `sleep 120` 挂起命令获批准后，打开人工终端获取 Lease 并阻塞任务（`human_control_active`），xterm/WS 输入输出与 `stty size` resize 生效 -> 关闭终端释放 Lease，任务可恢复。结束时清理远端 Supervisor、sshd 和临时目录。

## 验证边界与首版限制

- 首版远端目标仅支持 Linux x86_64 + glibc；不支持 musl（Alpine）或 ARM。
- 不支持图形桌面 Computer Use（无截图/键鼠、证据不接受 screenshot）、电源关机/休眠/整机快照/镜像重装或项目目录备份恢复；上述接口在服务端明确拒绝。
- 不支持 AI 插件开发模式（`developmentMode` 在 SSH 目标拒绝）；用户手动按项目启用的普通插件扩展仍在远端 Worker 进程内运行，属信任扩展代码，不受命令 Broker 审批约束。
- 主密钥 `ssh-credentials.key` 位于 OS 配置目录而非数据根，且不包含在 SQLite 迁移前备份中；跨机备份恢复数据根时必须单独安全备份并恢复该文件，否则需在档案页重新录入密码/私钥。
- 真实公网远端云主机、长时弱网/高延迟链路、跨多天的断线自动重连与 NAT 会话保活 soak 未在本轮验证；CI 验证范围为同机临时 OpenSSH 服务（GitHub `ubuntu-latest` 的 `local` 模式）与本地 WSL。
- Electron 安装包 / portable 中 `remote-worker-runtime` 资源的端到端打包安装已接入 `electron-builder.yml`、`package:control-plane` 与 `updates.ts` 回滚列表，但干净 Windows 机器上“全新安装桌面端连接公网 SSH 主机”的人工验收尚未执行。

## 复现

```bash
# 构建 + 单测 + lint + 打包检查
pnpm check
pnpm package:control-plane

# 真实 SSH 端到端 Smoke（Windows 默认 WSL；Linux 本机需 /usr/sbin/sshd 与非交互 sudo）
pnpm smoke:ssh

# 仅运行 Smoke（已完成 build:packages、control-plane build 与 package:remote-worker-runtime）
pnpm smoke:ssh:run
```

相关文档：[`README.md`](../../README.md)、[`docs/04-user-guide.md`](../../docs/04-user-guide.md)、[`docs/02-technical-design.md`](../../docs/02-technical-design.md)、[`docs/06-storage-guide.md`](../../docs/06-storage-guide.md)、[`docs/07-privacy.md`](../../docs/07-privacy.md) 与根目录 `.env.example`。
