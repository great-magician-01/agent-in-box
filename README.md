<h1 align="center">
  <img src="apps/web/public/logo.svg" alt="Agent-in-Box 图标" width="64" style="vertical-align: middle;">
  &nbsp;Agent-in-Box
</h1>

<p align="center">
  <strong>让 Agent 住进虚拟机，虚拟机住进你自己的电脑 🤖</strong><br>
  Router 分派任务，Worker 在 Linux / Windows 盒子里看屏幕、点鼠标、敲键盘；每个动作都能被观察、审批、接管和停止。
</p>

<p align="center">
  <img src="https://img.shields.io/badge/Electron-45-47848F?style=for-the-badge&logo=electron&logoColor=white" alt="Electron 45">
  <img src="https://img.shields.io/badge/Go-1.26+-00ADD8?style=for-the-badge&logo=go&logoColor=white" alt="Go 1.26+">
  <img src="https://img.shields.io/badge/React-19-61DAFB?style=for-the-badge&logo=react&logoColor=black" alt="React 19">
  <img src="https://img.shields.io/badge/TypeScript-5.9-3178C6?style=for-the-badge&logo=typescript&logoColor=white" alt="TypeScript 5.9">
  <img src="https://img.shields.io/badge/QEMU-WHPX%20%2F%20KVM-FF6600?style=for-the-badge" alt="QEMU WHPX / KVM">
  <img src="https://img.shields.io/badge/SQLite-WAL-003B57?style=for-the-badge&logo=sqlite&logoColor=white" alt="SQLite WAL">
  <img src="https://img.shields.io/badge/License-MIT-yellow?style=for-the-badge" alt="License MIT">
</p>

**Agent-in-Box** 是一个面向个人用户的本地 AI 虚拟机工作平台。你通过 Electron、本机网页、飞书或 QQ 与主会话 Router 对话；Router 把工作拆成持久任务，分派给完整的 Worker Agent；Worker 在你电脑上的 Linux 或 Windows 虚拟机里，用截图、鼠标和键盘把任务做完。

它不把聊天记录搬到桌面，也不是一次性远程桌面。项目、Worker、会话、任务、虚拟机、快照和归档都长期保存、停止、恢复和追溯；AI 与人工共用同一套执行锁，谁在操作桌面始终是确定的。

它也没有产品方服务器：长期 API Key、机器人凭据、数据库和虚拟机都在本机；模型请求经宿主 Model Broker 转发，VM 内拿不到长期密钥（SSH 远程目标上显式开启的"直连"档案是例外，见下文）；飞书和 QQ 由本地客户端通过官方长连接直接接入，不经过中转。

---

## 🧭 安全加固后的升级须知

本轮将 Worker RPC 协议提升到 `0.2.0`，并收紧了完成证据、插件启用、VM 管理传输和发布签名：

- 升级 Desktop 后需要重新打包并部署 Guest Runtime；旧 Guest 会在握手时被明确拒绝。
- 旧 VM 在下次启动时自动迁移到安全传输（Unix Socket / QMP TLS、VNC TLS + VeNCrypt）；
  正在运行的旧 VM 需停止并重新启动一次。
- 单张截图不再能单独证明任务完成；AI 插件测试报告只作诊断，插件必须由本机用户启用。
- 发布必须提供受保护的 Ed25519 公钥与签名 Secret；缺失时打包/发布失败关闭。

完整的协议、迁移、行为变更与外部验收矩阵见
[发行、升级与验收说明](docs/09-release-acceptance-and-upgrade.md)。

## 🤔 为什么是「Agent-in-Box」？

聊天机器人可以告诉你「怎么做」，但很多事得有人真的坐到电脑前。Agent-in-Box 想把这个「电脑前」变成一台可停止、可恢复、可被看见的虚拟机。

- 🖥️ **Agent 要真的动手**：Worker 通过 Computer Use 观察屏幕、点击、输入、滚动和拖拽；任务不是一段回答，而是一串可回放的桌面动作和证据。
- 📦 **盒子是隔离边界**：Worker 和文件工具天然活在 Guest 里；Router 与控制平面没有宿主 Shell，也不向模型开放任意 Hypervisor 指令。
- 🔐 **长期秘密留在盒子外**：Provider Key 只经 Electron `safeStorage` 解密；Guest 只拿绑定 Worker / VM / 任务的短期 Broker 令牌；机器人 Secret 不进入 VM。显式开启的"直连"（云端离线）档案是例外：远端进程内存里会持有档案子密钥或 Provider 主密钥，不落盘，详见 `docs/07-privacy.md`。
- 🧾 **完成要有证据**：模型说「做完了」不算完成；需要 Guest 文件 / 进程校验或人工验证，单张截图只作辅助证据，不能单独证明完成。
- 🕹️ **人始终能接管**：AI 与人工共用 Per-VM Execution Lease；只读观察不抢锁，人工接管显式抢占，旧 AI 动作会被拒绝。
- 🏠 **本地优先**：数据库、镜像、VM、产物和备份全在数据根目录；没有产品方服务器，远程 Relay 不是本地核心依赖。

## ✨ 一眼看懂

| 模块                | 你能得到什么                                                                                                                                                           |
| ------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 🖥️ **工作区**       | Codex 式三栏：左侧项目 / Worker 会话，中间 Router 或 Worker 主会话，右侧可展开只读观察栏；通知中心、文件投递和原生桌面通知                                             |
| 📁 **项目与任务**   | 多项目、项目与本地 VM / SSH 目标多对多绑定、持久任务队列、依赖与优先级、跨目标并发与同目标串行、任务看板显式建任务自动准备受管 Worker（幂等防重、失败可重试）、Trace / 截图 / 审批 / 产物                                             |
| 📦 **虚拟机**       | Ubuntu 24.04 桌面版与内置服务器版（无桌面）镜像开箱可下、按宿主资源推荐档位、cloud-init 失败可原 VM 重试、真实握手与截图自检后 execution_ready、Windows Golden Image、QEMU / WHPX 生命周期、快照、项目目录备份、共享 VM 影响确认、资源预算与空闲休眠                                            |
| 🤖 **Agent**        | 宿主 Router + Guest Worker、Pi 运行时、原生 / 摘要恢复、自动归档、Active Roster、可搜索 Archive Registry、按项目开启 MCP / 默认 Subagent                               |
| 🖱️ **Computer Use** | 截图、点击 / 双击、移动、输入、按键、滚动、拖拽、等待、完成；每一步动作与前后截图入库，受步数 / 时长 / 无进展保护；遇到扫码 / CAPTCHA / 手机验证码会暂停并通知人工处理 |
| 🔐 **安全**         | 只监听回环、本机访问密钥、HttpOnly 会话、CSRF / Origin 校验、Per-VM Lease、人工审批、Guest 证据校验、受保护的管理停止、日志与诊断脱敏                                  |
| 🧠 **模型**         | 多 Provider 配置、Worker 默认模型与 Router 模型、OpenAI-compatible / Anthropic Messages 流式转发、用量记录、短期令牌                                                   |
| 💬 **机器人**       | 飞书官方 SDK 长连接、QQ Bot API v2、身份 / 群白名单、绑定码、任务 / 审批通知、敏感操作二次确认                                                                         |
| 🚀 **运维**         | 首次启动向导、自定义数据根、存储迁移与备份、诊断报告、托盘 / 开机启动、更新检查 / 校验 / 回滚、Windows NSIS 与 Linux AppImage 打包                                     |

<table>
<tr>
<td width="33%">

### 🧑‍💻 想把活交出去的人

建一个项目，绑定一台或几台 VM，写清目标，然后让 Router 排队、分派、等待审批。任务跨重启还在，Worker 可以归档再恢复，长活不必一口气盯完。

</td>
<td width="33%">

### 🛡️ 在意边界的人

API Key、机器人 Secret、SQLite 和 VM 都留在本机。AI 在 Guest 里动手，宿主只给短期令牌；锁屏、UAC 和 Ctrl+Alt+Del 不绕过，交给人工。

</td>
<td width="33%">

### 🧰 愿意折腾的人

Electron + NestJS + React + Go + QEMU，没有隐藏云服务。数据目录、迁移、备份、诊断、阶段 Smoke 和打包脚本都在仓库里。

</td>
</tr>
</table>

## 🤖 Agent 不是住在聊天窗口里

主会话（Router）和 Worker 是两个不同的 Pi 运行时。Router 在宿主，只拿结构化工具：查项目、查看板、建任务、分派 Worker、归档和检索归档；它没有 Shell、宿主文件系统、VM 输入或 Supervisor 接口。Worker 在 Guest，拥有自己的 HOME、Pi 会话、工具和生命周期；它通过 Computer Use Broker 操作桌面，每个动作都要先确认 Lease 和最新截图。

| 角色                 | 住在哪里                       | 主要职责                                                                        |
| -------------------- | ------------------------------ | ------------------------------------------------------------------------------- |
| 🧭 **Router**        | 宿主 Pi 进程                   | 主会话、项目 / 看板 / 归档查询、任务创建与 Worker 分派；不接触 Shell 和 VM 输入 |
| 🛠️ **Worker**        | Guest 内的 Pi + Worker Runtime | 认领任务、观察桌面、调用 Computer Use、提交产物；独立会话，可归档 / 恢复        |
| 🖱️ **Guest Agent**   | Linux / Windows Guest          | 认证管理通道、GDI / X11 截图、鼠标键盘、心跳、workspace 归档 / 恢复             |
| 📦 **VM Supervisor** | 宿主 Go 服务                   | ACL、QEMU / WHPX 生命周期、QMP 对账、快照；不向模型开放任意指令                 |
| 🧠 **Control Plane** | 宿主 NestJS                    | 项目、任务、Worker、Lease、审批、Model Broker、机器人、通知和持久化             |

> 一次任务长这样：你说目标 → Router 建持久任务 → 队列按 VM 认领 → Worker 在 Guest 里观察 / 操作 → 每步写入 Trace 与截图 → Guest 证据或 completion 截图通过校验 → 任务完成。模型自述和「看起来像完成了」都不算数。

### 把 SSH 远程主机当作一台“VM”来用

除了本地 QEMU VM，`vm_instances` 也保存 `target_kind='ssh'` 的执行目标（`image_id` 为空，不调用本地 Go Supervisor）。两者共享项目绑定、会话选择目标、单目标串行队列、`vm_leases` 人机互斥、审批、Trace/回放与任务产物闭环：

- **一键「连接并准备」与真实预检**：在「设置 → SSH 远程主机」一键完成连接测试、TOFU、执行目标准备、后台运行时部署与工作目录检查，也可直接在「虚拟机」页点「添加 SSH 远程主机」（弹窗「连接远程电脑」，默认立即连接部署）。支持粘贴 `ssh -p 2222 user@host` / `ssh://user@host:port` 命令自动识别地址端口用户名。首版支持 **Linux x86_64 (amd64) + glibc ≥ 2.28**；预检在上传约 83 MB 运行时前实际检查本机运行时包是否就绪、glibc 版本、SFTP、本地与反向 TCP 转发（能区分端口未监听的管理允许与策略禁止）、工作目录与运行时目录可写且非 `noexec` 及磁盘 ≥384 MiB，任一不满足则 `supported=false` 记为测试失败并逐项列出原因，不报虚假绿色成功；musl/Alpine、ARM 与旧 glibc 明确拒绝，不留半装目录。
- **Worker 直接运行在远端 Linux 主机**：远端用户态 Supervisor（自带 Node，不依赖 systemd、普通隧道模式不需要 root/sudo）托管 `WorkerRpcServer` 与 Pi，仅绑远端 `127.0.0.1`。认证支持密码、私钥（支持无扩展名 `id_ed25519`/`id_rsa` 文件读取，拦截 `.pub` 公钥）和本机 SSH Agent（`authType=agent` 用本机 ssh-agent 登录，始终 `agentForward: false` 不转发 agent）；`keyboard-interactive` 自动回答密码类与回显用户名提示，OTP/自定义 PAM 提示给出带具体提示文本的明确错误，密钥/口令/认证尝试过多等失败分类清晰，确定性认证失败不换 IP 重试触发封禁。
- **工具不直连绕过审批**：远端 Pi 以 `capabilities=["remote_workspace"]` 启动（`--no-builtin-tools`），内建 `bash`/`read`/`write`/`edit`/`grep`/`find`/`ls` 由 `workspace-extension.js` 同名覆盖为 Broker 客户端，另提供 `task_complete`、`push_file`、`pull_file`。命令与文件操作经 SSH 反向隧道回到宿主 **Workspace Broker**（仅绑宿主回环，默认端口 `6724`）完成令牌受众（`audience='workspace'`）、任务代际、Lease、预算、路径根与审批检查后，再由宿主持有的 `ssh2` 连接池通过 SSH/SFTP 回到目标远端执行。
- **凭据与模型 Key 分离**：SSH 密码/私钥/口令用 AES-256-GCM 加密存 SQLite，主密钥是独立本地文件 `<config-dir>/ssh-credentials.key`（POSIX 0600，默认在数据根之外）；这与 Electron `safeStorage`（保护模型/机器人 Key）是两套独立机制，浏览器开发模式也可用。长期 SSH 秘密绝不写入远端文件、环境变量或命令行，也不做 `agentForward`。Provider Key 仍只在宿主 Model Broker；只有显式开启的"直连"档案会把子密钥或主密钥放进远端进程内存（不落盘）。
- **主机指纹与地址安全**：兼容读取 `~/.ssh/known_hosts`（含 `|1|` 哈希条目）+ TOFU 首次确认；已钉住指纹变化时拒绝且不提供一键信任，必须在「设置 → SSH 远程主机 → 已信任主机指纹」列表显式删除旧记录。连接直连解析校验后的数字 IP（允许公网/内网/CGNAT/回环，拒绝链路本地 `169.254/16`/`fe80::` 与保留段），防 DNS rebinding。
- **生命周期、进度与重启恢复**：已健康连接的目标 `ensureRunning`/`start` 幂等返回，不会为第二个 Worker 重建隧道掐断现有连接；连接通过后台任务执行并持久化 `progressPercent`/`progressMessage` 供前端轮询展示，不再受 30 秒页面默认超时误报。控制平面重启会恢复卡住的 `starting`/`stopping`（含孤儿 `running` 隧道缺失目标）并按 `desired_state` 自动重连，运行时看门狗处理超时残留；连接中也可手动「取消连接」。停止 = 停止调度、优雅停止托管 Worker 进程并断开托管连接（等待覆盖 Supervisor 自身退出预算，并清理该运行时根下残留 `worker-rpc-main.js`；Worker RPC 就绪还核对 `status.json` PID 与监听端口属主防旧孤儿假健康）。**绝不关闭远端机器电源**；快照、休眠、镜像重装、项目目录整机备份与图形桌面 Computer Use 在 UI 隐藏并在服务端拒绝。
- **工作目录优先级与预检**：项目绑定 `guestWorkspacePath` 优先于目标 `defaultWorkspacePath`，Pi 的 cwd、文件工具相对路径、`bash` 默认 cwd 和允许根统一指向项目绑定目录；允许根还包含目标默认目录、`/tmp` 与 `additionalAllowedRoots`（词法 + SFTP `realpath` 校验）。已连接目标绑定/改绑目录会先验证目录可写（不存在则自动创建）；未连接目标可先绑定，启动 Worker 前会自动确保连接与目录可用，不会在 Pi `spawn ENOENT` 后才报错。会话下拉框会预过滤禁用「单会话单主机」冲突的 SSH 目标并写明占用主机名；会话页 `createWorker` 超时会先对账已有 Worker 避免重复创建。
- **项目双目录，默认免配置**：新建项目只填名称，可选一个本机文件夹作为「本机资料与交付目录」（系统对话框选择、可一键打开，用于存放项目资料、导入任务附件和保存 AI 交付文件，不挂载进任何 VM/SSH）。执行目录默认按项目自动隔离——Linux VM 在 `/home/aib-worker/workspace/projects/<项目名>-<项目ID>`，Windows VM 在 `C:\Users\aib\AgentInBox\workspace\projects\…`，SSH 目标在其默认工作目录下的 `projects/…`——首次启动 Worker 前自动创建并校验可写；也可在项目「设置」里在目标上浏览、新建并选择已有文件夹。详见 [用户指南 · 项目](docs/04-user-guide.md#4-项目任务与-worker) 与 [用户指南 · 12.4](docs/04-user-guide.md#124-项目绑定会话选目标与模型要求)。
- **档案修改不随意断连，重绑与目标设置有界面**：零改动保存是后端纯 no-op（前端也不发空 PATCH）；改名称、审批策略、工作目录或密码/私钥**不会断开现有隧道和运行任务**（新连接自动用新凭据），只有改地址/端口/用户名才优雅重建隧道并尽量复用远端 Supervisor。`ensureTargetForProfile` 不覆盖已有目标名称/目录，重复 `POST /ssh/targets` 返回 409。**设置 → SSH 远程主机 → SSH 执行目标**提供完整的「目标设置」（名称、`defaultWorkspacePath`、`additionalAllowedRoots`、`remoteRuntimeRoot`、`maxToolCalls`、时长和传输上限）和「重绑档案」入口——档案删除后留下的未绑定目标可直接在界面重新指向其他档案。
- **审批与人工独占**：档案默认 `non_readonly`（保守白名单只读命令与只读文件工具自动，其余审批），可切 `all`（所有 bash 与写操作审批）或 `none`（免审批，UI 强风险提示），或开启 `readOnly` 硬禁变更。打开交互式 SSH 终端即获取 human Lease 独占接管：中止同目标正在执行的 AI 远程命令，将在跑任务置为 `Blocked`（`human_control_active`）；关闭终端释放 Lease 后在任务看板“重新排队”即可恢复。
- **出站 SSH ≠ 入站远程访问**：连接 SSH 服务器是本机控制平面向外发起的出站连接，不会改变 `CONTROL_PLANE_HOST` 必须为本机回环的限制；远程 Web / Relay 仍未实现。

一键连接并准备、预检明细、目标设置与重绑、TOFU、档案修改影响和故障排查见 [用户指南 · SSH 远程主机](docs/04-user-guide.md#12-ssh-远程主机执行目标)，技术细节见 [技术设计 · 第 20 节](docs/02-technical-design.md#20-ssh-远程主机执行目标026)，验收记录见 [`tests/phase15/`](tests/phase15/summary.md)。

### 任务看板自动准备 Worker（显式用户任务）

在任务看板点「新建任务」（`POST /api/v1/tasks`），或对待入队未分配 Worker 的任务执行「重试」/「重新排队」时，控制平面会在**后台异步准备受管 Worker** 并立即返回任务，慢速 SSH 首次部署不会让建任务请求超时：

- **防重复与持久进度**：同一未改动草稿复用 `Idempotency-Key`，超时重试或连点返回原任务；准备状态（`preparing` / `waiting_dependencies` / `waiting_vm` / `ready` / `failed`）和说明持久写入任务事件与摘要，任务详情横幅随时显示进度并提供「重试准备 Worker / 重新检查」。
- **先复用再恢复最后新建**：优先用同目标已连接的空闲/串行队列 Worker → 等刚启动（120 秒内）的 Worker 接入 → 恢复已有受管会话 → 新建受管 Worker；同一任务并发请求合并、同一目标串行准备。**只自动使用受管（Broker）档案**：若默认档案是直连/原生离线模式会找其他启用的受管档案，一个受管档案都没有时明确报错，绝不自动开直连离线或 Claude Code 会话（云端离线会话本身也不支持恢复原会话）。
- **启动策略**：默认手动启动。机器未启动或 SSH 主机未连接时，任务会等待；在「虚拟机」页启动或连接后，系统会继续准备。按需启动策略会在资源预算允许时尝试启动目标。

## 🛡️ 盒子里的安全边界

| 边界                | 做法                                                                                                                                  |
| ------------------- | ------------------------------------------------------------------------------------------------------------------------------------- |
| 🔑 **长期秘密**     | Provider Key 只经 Electron `safeStorage` 解密，由宿主 Model Broker 持有；机器人 Secret 只在宿主；Guest 拿不到长期凭据；直连档案的子密钥或主密钥只在远端进程内存                 |
| 🎫 **短期令牌**     | Worker RPC、Model Broker、Computer Use Broker、noVNC 各自使用绑定 VM / Worker / 任务 / 会话的短期令牌，可轮换、可撤销                 |
| 🕹️ **执行锁**       | Per-VM Execution Lease 让 AI 与人工互斥；只读观察不取锁、不转发输入；人工接管显式抢占                                                 |
| ✅ **审批与保护**   | 项目级审批动作、步数 / 时长上限、无进展与重复动作检测、最新截图 / 分辨率校验；等待审批时占用该 VM 执行位                              |
| 🧾 **完成校验**     | Guest 文件 / 进程证据（大小、SHA-256、PID）或重新截图；连续失败会阻塞任务                                                             |
| 🚫 **系统安全桌面** | Windows 锁屏 / UAC 返回 `session_locked` / `secure_desktop`，任务转 `blocked`；不绕过系统机制                                         |
| 🌐 **本机 Web**     | 只允许回环监听；访问密钥 0600；HttpOnly + SameSite=Strict 会话；CSRF、Host、Origin、Sec-Fetch-Site 校验；无宽松 CORS                  |
| 🧹 **可观测与脱敏** | 动作 / 截图 Trace、任务事件、诊断报告；访问密钥、Bearer、Provider Key、机器人 Secret、Cookie、PEM 私钥块与 SSH 凭据在日志和诊断中脱敏 |

## 📦 一台电脑，几个盒子

| 能力                 | 说明                                                                                                                                                      |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 🐧 **一键 Linux VM** | 首次初始化自动准备 QEMU、版本化 Ubuntu 24.04 镜像和默认工作区；资源档位按宿主能力选择，cloud-init 自动安装 XFCE、Guest Agent、Node / Pi 与 Worker         |
| 🪟 **Windows VM**    | 合法 ISO 或内部 Golden Image；IDE 磁盘、e1000、标准 VGA、xHCI + USB tablet，不依赖 stock Windows 缺少的 VirtIO；最低建议 4 GiB / 32 GiB                   |
| 🧩 **混合项目**      | 一个项目可同时绑定 Linux 和 Windows VM；同 VM 串行、跨 VM 并发，看板显示 `vmOsFamily`                                                                     |
| ⚖️ **资源调度**      | Host Reserve、Soft Memory Budget、按需自动启动 / 恢复、`waiting_resources`；空闲休眠只作用于无任务、无 Worker、无 Lease 的 VM                             |
| 🧷 **共享与快照**    | 多项目共享 VM 时明确展示桌面 / 软件 / 系统状态；整机快照只允许 stopped VM，恢复前列出受影响项目并二次确认；项目目录备份独立校验                           |
| 💾 **存储与迁移**    | 应用配置与数据根分离；迁移在存储锁下复制、校验哈希、在线备份 SQLite；失败保留旧目录；旧目录不自动删除                                                     |
| 🌐 **SSH 远程主机**  | 把 SSH Linux 服务器当作与本地 VM 并列的执行目标：Worker 运行在远端，命令与文件工具经宿主 Broker 审批后回传远端执行；支持人工独占终端，不做电源 / 快照操作 |
| 🖥️ **服务器版 VM**  | 创建 VM 时可选“服务器版（无桌面）”：无图形环境、不签 CUA 令牌，只有文件与命令行工具、可用纯文本模型；需要 `linux-server-worker` 镜像 |
| 🌐 **浏览器工具**   | 档案能力标签加 `browser` 后，Worker 用目标内已装的 Chrome / Chromium / Edge 无头 + CDP 操作网页（11 个 `browser_*` 工具），不回调宿主、不新增依赖 |
| 🤖 **Claude Code 适配器** | 第一个非 Pi 引擎（首版只支持直连/离线：SSH 目标 + `direct` + `native` 档案），真实 CLI 2.1.358 已通过集成测试 |

## 🧠 模型与入口

设置页可以维护多套 Provider：在同一张表单中填写 Base URL、API 类型、API Key 和模型列表，一次保存。Base URL 支持 HTTP 与 HTTPS；「拉取模型」会请求服务商的 `GET /models` 并把结果列为可点选项，拉不到就手动填写。模型可声明是否支持图片输入；Computer Use Worker 必须使用支持图片的多模态模型，否则创建/恢复 Worker 会被拒绝。Worker 默认模型和 Router 模型分开选择；Router 空闲时应用新模型并重建会话，已有 Worker 切换模型会归档旧会话再新建。长期 API Key 只显示「已保存 / 未保存」，不在接口或页面回显。

飞书和 QQ 都从本机出站：

- 飞书：官方 `@larksuiteoapi/node-sdk` WebSocket + Open API。
- QQ：Bot API v2 WebSocket Intents + REST。
- 单聊按绑定授权，群聊必须显式加入白名单；飞书群聊必须 @ 机器人，QQ 只处理 @ 机器人的事件。
- 任务、审批和 Router 回合事件会回到来源会话；取消、重试、批准 / 拒绝等敏感操作需要管理员二次确认。
- 首版不发附件；QQ 被动回复窗口外发送失败会明确报错。没有产品方机器人中继。

> Agent 扩展：Subagent 随 Worker Runtime 默认安装；MCP 默认关闭，可在项目设置中按项目开启。高级设置的“插件”支持本地包校验、不可变注册、按项目启用和版本快照；AI 插件开发使用显式创建的 Guest Development Worker，测试通过后才能注册，当前项目自动启用需单独授权。所有扩展变更只影响新建／恢复的 Worker 会话，不热改运行中的 Pi，也不会自动安装 MCP Server 或注入凭据。

## 🏗️ 架构与几条不肯让步的原则

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ Electron shell                                                             │
│  BrowserWindow (sandbox) · preload whitelist IPC · tray · safeStorage      │
│  native notifications · autostart · update check / rollback                │
└───────────────────────────────┬────────────────────────────────────────────┘
                                │ supervise / local HTTP + WebSocket
┌───────────────────────────────▼────────────────────────────────────────────┐
│ NestJS control plane + React Web UI (same origin, 127.0.0.1 only)          │
│  host Router Pi · projects · tasks · workers · models · bots               │
│  approvals · notifications · storage · diagnostics · SQLite (WAL)          │
└───────┬─────────────────────────────────────┬──────────────────────────────┘
        │ ACL token                           │ short-lived broker tokens
┌───────▼──────────────────────┐      ┌───────▼──────────────────────────────┐
│ Go VM Supervisor             │      │ Linux / Windows Guest                │
│ QEMU / WHPX · QMP · snapshots│      │ Guest Agent · Worker · Pi            │
│ lifecycle · state reconcile  │      │ Computer Use · workspace             │
└──────────────────────────────┘      └──────────────────────────────────────┘
```

1. **后端才是权限边界。** 认证、授权、VM 绑定、Lease 和可见性判断都在服务端执行；前端隐藏按钮只是体验，不是安全措施。
2. **长期秘密不出宿主。** API Key 只经 `safeStorage` 解密，Guest 只拿短期令牌；机器人 Secret 和数据库不进入 VM。唯一例外是用户显式开启的"直连"档案：子密钥或主密钥只在远端进程内存、不落盘。
3. **同一 VM 同时只有一个执行者。** AI 与人工共用 Per-VM Execution Lease；人工接管抢占 AI，旧动作和失效控制台输入一律拒绝。
4. **数据库是任务事实源。** 任务、Worker、Lease、Outbox 和事件去重都持久化；控制平面重启后对账，不重复执行，也不重放旧动作。
5. **完成必须由 Guest 证据校验。** 模型的自我总结不能直接把任务置为完成；文件 / 进程证据和重新截图才是闭环。
6. **Router 只持结构化工具。** 宿主 Shell、VM 输入和 Supervisor 接口不对模型开放；任何桌面动作都要经过 Lease、Broker 和审计。

> 当前验证栈：Electron 45.2.3 · NestJS 12 · React 19.3.1 · Vite 8.3.7 · better-sqlite3 13 + Kysely 0.29 · Go 1.26 · Vitest 5.1。

## 🚀 快速开始

### 环境要求

| 依赖          | 版本 / 说明                                                                                      |
| ------------- | ------------------------------------------------------------------------------------------------ |
| 操作系统      | Windows 11 + WHPX 是首要目标；Linux / WSL 可开发、跑测试和 Smoke，真实 Hypervisor 验收需对应环境 |
| Node.js       | 22.19 或更高（当前验证环境为 24）                                                                |
| pnpm          | 11.22（由根 `packageManager` 固定）                                                              |
| Go            | 1.26 或更高（以 `go.mod` 为准）                                                                  |
| QEMU          | Electron 可托管下载到数据根，也可在设置中选择已有 QEMU；Windows 用 WHPX，Linux 用 KVM            |
| 模型与机器人  | 至少一套 OpenAI-compatible 或 Anthropic Messages Provider；飞书 / QQ 凭据可选                    |
| Windows Guest | 需要合法 ISO 或内部 Golden Image；建议至少 4 GiB 内存 / 32 GiB 磁盘                              |

启用 Corepack 后可自动使用固定 pnpm 版本：

```bash
corepack enable
corepack prepare pnpm@11.22.0 --activate
pnpm install
```

### 第一步：把桌面壳跑起来

```bash
pnpm dev:desktop
```

`pnpm dev:desktop` 会**自动准备开发所需的全部运行时与组件资产**，全新克隆仓库第一次跑也不需要先手动执行打包命令：

- 先构建共享 `packages/**`，再执行 SSH 远端 Worker 运行时打包（`package-remote-worker-runtime.mjs`）和 VM Supervisor 打包（`package:vm-supervisor`）；
- 随后检查 `release/router-runtime`（宿主 Router Pi CLI）和 `release/guest-runtime/linux-amd64/manifest.json`（VM cloud-init 初始化资产）**是否已存在**：缺失时自动运行 `package-router-runtime.mjs` 和 `package-guest-runtime.mjs` 补齐（首次需联网下载固定版本 Node / Pi 等依赖并进入本地缓存，后续命中缓存更快）；
- 最后构建 Web、控制平面、桌面壳并启动 Electron。Electron 会监管控制平面，并在资源就绪时托管 Go VM Supervisor。
- 控制这两个自动补齐步骤的环境变量：`AGENT_IN_BOX_SKIP_DEV_RUNTIME_PACKAGE=1` 跳过自动补齐（例如完全离线且确认 `release/` 已备好）；`AGENT_IN_BOX_FORCE_DEV_RUNTIME_PACKAGE=1` 强制重打包 Router Pi 与 Guest 资产。

如果只想在浏览器里开发 Web 与控制平面：

```bash
pnpm dev
```

注意 `pnpm dev` 与 `pnpm dev:desktop` 的职责不同（纠正“所有开发模式都已自动打包”或“桌面开发仍需手动打包”两种误解）：根 `package.json` 的 `dev` 脚本只做 `pnpm build:packages` 并并行启动 Web Vite 开发服务（`http://127.0.0.1:5173`）和控制平面（`http://127.0.0.1:3000`），**不会**启动 Electron / 桌面托管的 Supervisor，也**不会**自动把 Router Pi、Guest 初始化资产、VM Supervisor 二进制或 SSH 远端运行时包写进 `release/`。因此：

- 只改纯页面 / 普通 API 逻辑时，`pnpm dev` 即可直接开发。
- 若要在纯浏览器开发里实际跑本地 VM 准备、宿主 Router Pi 或 SSH 远端部署：先跑一次 `pnpm dev:desktop` 让它把 `release/` 资产备好（会复用缓存），再改用 `pnpm dev`；或按需手动执行一次对应的 `pnpm package:guest-runtime` / `package:router-runtime` / `package:remote-worker-runtime`（打包脚本是离线开发补齐时的备选手段，而不是每次桌面开发的必做前置）。
- 单独 `pnpm dev` 需要本地 VM 时，按下方命令单独启动 `go run` VM Supervisor 即可：控制平面 `supervisor.client` 默认连 `127.0.0.2:7610`，在未显式配置 URL 时会自动回退重试 `127.0.0.1:7610`（`go run` 默认绑定地址），并认 `AGENT_IN_BOX_DATA_ROOT` / 配置目录对应的 ACL token 身份，只需与控制平面共用同一个数据根即可对上。
- 在 SSH 场景下，如果忘记准备 `release/remote-worker-runtime/`，SSH「测试连接 / 连接并准备」预检会提前明确报出缺包原因和应运行的打包命令，不会再显示“测试连接成功”后等到部署或建 Worker 才失败。

- Web：`http://127.0.0.1:5173`
- 控制平面：`http://127.0.0.1:3000`
- 健康检查：`http://127.0.0.1:3000/api/v1/health`

浏览器首次访问需要本机访问密钥。控制平面启动后在配置目录创建 `web-access-key`：

- Windows：`%APPDATA%\AgentInBox\web-access-key`
- Linux：`~/.config/agent-in-box/web-access-key`
- 设置了 `AGENT_IN_BOX_CONFIG_DIR` 时位于该目录

把文件中的 `aib_...` 粘贴到解锁页即可；Electron 会自动读取并登录，Renderer 不接触密钥。本机自动化可使用 `Authorization: Bearer <key>`。控制平面只允许回环监听，远程访问不在当前范围。

单独运行 VM Supervisor（例如只用 `pnpm dev`）：

```bash
go run ./services/vm-supervisor/cmd/vm-supervisor
```

Supervisor 与控制平面读取同一个 `AGENT_IN_BOX_DATA_ROOT` 或首次向导保存的 `app-config.json`；默认 ACL 令牌位于 `<data-root>/supervisor-acl.token`。QEMU 不在 PATH 时用 `-qemu-system` 和 `-qemu-img` 指定固定二进制路径。端口、Broker 令牌、机器人凭据等高级配置见 [`.env.example`](.env.example) 与 [技术设计](docs/02-technical-design.md)。

### 第二步：走一遍首次启动

1. 在首次启动向导里确认或改选数据保存目录；资源、自动启动和敏感操作审批使用安全默认值。
2. 选择服务商或填写自定义网关地址，输入 API Key（免密网关选择「无需 API Key」），拉取并选择模型，也可以手填模型 ID。点击「验证并保存」进入工作区。暂时没有模型也可以跳过。
3. 默认不下载本机虚拟机组件。只用远程主机时，可在工作区添加 SSH 连接；需要本机环境时，在向导中选择立即准备，或稍后从首页开始。
4. 多项目、多 VM、自定义资源、模型拆分、QEMU 路径和存储迁移仍保留在高级设置中。发布包同时内置 Guest 与宿主 Router Pi 运行时资产。

### 第三步：确认服务真的活了

```bash
curl -s http://127.0.0.1:3000/api/v1/health
# {"status":"ok","service":"control-plane","protocolVersion":...}
```

登录后访问 `/api/v1/runtime` 可以拿到解析后的存储布局和数据库路径。VM Supervisor 与 Guest Agent 也提供 `/healthz` 和 `/readyz`；Guest Agent 的认证管理接口还需要对应 token 文件。更多排障与首次使用细节见 [用户指南](docs/04-user-guide.md)。

### 常用命令

```bash
pnpm check                    # lint + typecheck + Vitest + Go test + 构建
pnpm test                     # 前端与 Go 测试
pnpm build                    # 所有 TypeScript 包 + Go
pnpm typecheck
pnpm lint
go vet ./...

pnpm smoke:phase2             # 阶段 Smoke；phase3～phase14 同理
pnpm smoke:ssh                # 真实 OpenSSH 端到端 Smoke（Windows 默认走 WSL，Linux 本机 sshd）
pnpm package:desktop:dir      # 当前平台目录包
pnpm package:desktop:win:portable
pnpm package:desktop:win      # Windows 或可用的 wine；NSIS 安装包
pnpm package:guest-runtime    # Linux Guest Agent / Worker / Node / Pi / cloud-init 资产（dev:desktop 缺时自动准备）
pnpm package:router-runtime   # 宿主 Router Pi 与 Windows/Linux 生产依赖（dev:desktop 缺时自动准备）
pnpm package:remote-worker-runtime # SSH 远端自包含 Worker 运行时包（linux x64 glibc；dev:desktop 每次自动打包）
pnpm package:vm-supervisor    # Windows / Linux Supervisor 二进制
pnpm release:checksums        # release/SHA256SUMS 与 build-manifest.json
```

上面这些 `package:*` 单步脚本主要用于 CI / 发布打包（`package:prepare` 会把控制平面、Supervisor、Guest、Router 和 SSH 远端运行时全部打包后装入桌面安装包，安装包用户无需手动执行），以及单独用 `pnpm dev` 做浏览器开发时按需补齐缺失资产；日常 `pnpm dev:desktop` 已自动执行其中必需的几步。

阶段 Smoke 的完整清单、各项断言和未关闭门槛见 [`tests/`](tests) 与 [`scripts/`](scripts)。CI 在 `.github/workflows/ci.yml` 中运行 `pnpm check`、`go vet`、关键 Go 包 race 测试和阶段 2～14 服务 Smoke；Windows / Linux 双矩阵使用固定 pnpm、Node 和 `go.mod` 中的 Go 版本。

## 📦 打包、更新与卸载

- `pnpm package:desktop:dir` 生成当前平台目录包；`pnpm package:desktop:win:portable` 可在 Linux / WSL 直接构建 Windows portable exe；`pnpm package:desktop:win` 生成 per-user NSIS 安装包，需要 Windows 或可用的 wine。
- 推送 `vX.Y.Z` tag 后，`.github/workflows/release-assets.yml` 校验 tag 与所有产品包版本一致，构建 Windows x64 NSIS、Linux x64 AppImage、QEMU 与 Guest Runtime，生成 `desktop-SHA256SUMS` 并上传到同名 GitHub Release。桌面安装包的平台代码签名不在 CI 中自动完成，仍需按外部证书流程处理。当前发布矩阵不包含 macOS，因为 Darwin VM Supervisor 与运行时资产尚未补齐。
- 日常版本由 Release Please 维护：`fix` 提升 patch、`feat` 提升 minor、带 `!` / `BREAKING CHANGE` 的提交提升 major。它会在 `main` 上维护 Release PR；合并该 PR 后自动更新产品包版本与 `CHANGELOG.md`、创建对应 tag / Release，并显式调度同一个资产发布工作流。无需为机器人配置个人访问令牌。
- 如果构建 artifact 已成功但最后的 Release 汇总失败，可手动运行 `Release assets`，填写目标 `tag` 和原运行的 `artifacts_run_id`，只重新汇总并上传已验证产物，不重复构建。
- NSIS 不申请管理员权限，安装后提示首次启动向导；卸载默认保留 VM、数据库和用户数据。只有用户明确选择删除且目录带有数据根标记时，才调用清理工具。
- 更新使用 HTTPS Manifest：响应为 `{ manifest, signature }`，`signature` 是 `manifest` 规范化 JSON 的 Ed25519 签名；桌面端用 `AGENT_IN_BOX_UPDATE_PUBLIC_KEY`（PEM 或 base64 SPKI）或安装包内 `update-public-key.pem` 校验后才下载。打包版默认从 GitHub Releases 的 `releases/latest/download/update-manifest.json` 检查更新（`releases/latest` → tag → CDN 的重定向会逐跳校验，只允许 HTTPS / 回环 HTTP），`AGENT_IN_BOX_UPDATE_FEED` 可覆盖为其他更新源（开发时可设 `AGENT_IN_BOX_ALLOW_CUSTOM_UPDATE_FEED=1`），UI 不再接受更新源编辑。自动检查（启动后及每 4 小时）和后台自动下载默认开启，可在 设置 → 通用 关闭；下载完成后只发通知，**安装前仍必须原生确认**，随后备份数据库与已安装资源并重启到新版本，失败可回滚。已下载且仍与签名清单一致的安装包会被复用，不会重复下载。Windows 静默安装以 `--updated /S --force-run` 运行并在完成后自动重启；Linux AppImage 原地替换自身（旧文件保留为 `.old`）。Windows 上替换 `app.asar` 等资源可能受文件锁影响，干净安装环境的升级 / 回滚仍需验收。
- 注意：0.6.0 及更早的安装包没有默认更新源，无法自动更新到首个带此功能的版本，需要手动升级一次，之后才进入自动更新轨道。
- 受限网络下可设置镜像：

```bash
ELECTRON_MIRROR=https://npmmirror.com/mirrors/electron/ \
ELECTRON_BUILDER_BINARIES_MIRROR=https://npmmirror.com/mirrors/electron-builder-binaries/ \
pnpm package:desktop:win:portable
```

- 发布资产清单、SHA-256 和构建 Manifest 由 `pnpm release:checksums` 生成；它不等于外部代码签名。桌面更新清单 `update-manifest.json` 由发布工作流的 publish 作业用 `scripts/build-update-manifest.mjs` 基于两个安装包的 SHA-256 / 大小生成，再用 `pnpm sign:update-manifest` 等价的步骤以 `AGENT_IN_BOX_RUNTIME_ASSETS_SIGNING_KEY` 签名（与 `runtime-assets.json` 同一把 Ed25519 密钥，用途域不同、不可互相重放），并校验该密钥与安装包内置的 `AGENT_IN_BOX_UPDATE_PUBLIC_KEY_PEM` 匹配；密钥缺失或不匹配时拒绝发布；它属于固定发布计划，并随 Release 一起上传。公钥通过 `AGENT_IN_BOX_UPDATE_PUBLIC_KEY` 或安装包内 `update-public-key.pem` 提供给桌面端。
- 从旧版本升级后：仍在运行的 VM 使用旧的 `127.0.0.1` hostfwd / VNC / QMP 绑定，请停止并重新启动 VM 以采用 `127.0.0.2` 隔离；旧版残留的控制平面进程没有实例 nonce，桌面端会拒绝接管，请先关闭它。Guest 内的 Guest Agent 启动脚本需要更新到带 `-allowed-client-cidrs 10.0.2.2/32` 的版本（重新 provisioning 或手动更新服务）。

## 📂 项目结构

```text
agent-in-box/
├── 🖥️ apps/
│   ├── desktop/          Electron 无特权壳、控制平面监管、托盘、safeStorage、更新
│   └── web/              React + Vite 本地 Web UI；public/logo.svg 为品牌图标
├── 🧩 services/
│   ├── control-plane/    NestJS 控制平面、SQLite、任务 / Worker / 模型 / 机器人 / 审批
│   ├── vm-supervisor/    Go 宿主机 VM 管理（ACL、QEMU / WHPX、QMP、快照）
│   └── guest-agent/      Go Guest Agent（截图 / 输入 / 心跳 / workspace）
├── 📦 packages/
│   ├── protocol/         跨进程协议与事件类型
│   ├── domain/           任务 / Worker 状态机与绑定规则
│   ├── config/           数据目录和本地服务配置
│   ├── agent-runtime/    Worker Engine、Pi RPC、Guest Worker RPC
│   ├── computer-use/     Computer Use 动作协议与校验
│   ├── bot-connector/    飞书 / QQ 长连接、Ingress / 去重
│   └── ui/               状态文案与样式辅助
├── 🧱 internal/          Go 共享实现：QMP、Guest Agent、VM Provider、Supervisor、镜像下载、健康检查
├── 🧪 scripts/           开发启动、打包、发布校验和阶段 Smoke
├── 🗂️ images/            Linux Guest Runtime、Windows Golden Image 资产
├── ✅ tests/             阶段 0～14 及 SSH 远程主机（phase15）验收记录、任务集与安全矩阵
├── 📚 docs/              产品、技术、计划、用户、机器人、存储、隐私
├── ⚙️ .github/workflows/ CI 与发布资产
├── package.json / pnpm-workspace.yaml
├── go.mod
├── .env.example
└── LICENSE（MIT）
```

## 🎨 界面与视觉

工作区采用 Codex 式三栏：左侧项目 / Worker 会话，中间 Router 或 Worker 主会话，右侧只读观察栏。品牌图标源文件是 [`apps/web/public/logo.svg`](apps/web/public/logo.svg)，浏览器 favicon 与 Electron / NSIS / AppImage 图标都由它导出；桌面图标资产在 `apps/desktop/build/`。

## 💾 数据目录

小体积应用配置保存在 OS 配置目录，大文件全部位于用户选择的数据根目录：

- 配置目录：Windows `%APPDATA%\AgentInBox`；Linux `~/.config/agent-in-box`；macOS `~/Library/Application Support/AgentInBox`
- 默认数据根：Windows `%LOCALAPPDATA%\AgentInBox`；首次向导要求确认或改选；`AGENT_IN_BOX_DATA_ROOT` 可强制锁定
- 布局：`images/`、`downloads/`、`vms/<vm-id>/`、`snapshots/<vm-id>/`、`artifacts/`、`archives/`、`inbox/`、`remote-downloads/`、`backups/`、`tools/qemu/`
- SSH 凭据主密钥：OS 配置目录下的 `ssh-credentials.key`（独立于数据根，0600；可用 `AGENT_IN_BOX_SSH_MASTER_KEY_FILE` 覆盖）。**只备份或迁移数据根而不备份该文件，将无法解密已保存的 SSH 密码/私钥**；SQLite 迁移前备份同样不含主密钥
- SQLite：数据根下的 `agent-in-box.sqlite`，WAL 模式 + 外键约束；启动时执行内置 Migration Runner（026 重建 `vm_instances` 增加 `target_kind` 并允许 `image_id` 为空，按 SQLite 官方流程在事务外关闭外键、提交前执行 `foreign_key_check`）
- 迁移：存储锁下复制并逐个校验文件哈希，SQLite 在线备份并执行 `integrity_check`，全部成功后原子更新配置；失败保留旧目录
- 迁移前备份：检测到待应用 Migration 时先写入 `backups/pre-migration-*.sqlite`、校验完整性并保存 SHA-256；默认保留 5 份

更完整的存储、备份和恢复步骤见 [存储与备份指南](docs/06-storage-guide.md)。

## 📚 文档地图

所有需求与设计决策以 [`docs/`](docs) 和 [`tests/`](tests) 为准，聊天记录不作为最终依据。

| 文档                                                                                | 它回答什么问题                                                |
| ----------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| [`01-product-solution.md`](docs/01-product-solution.md)                             | 产品定位、核心原则、概念模型与功能范围                        |
| [`02-technical-design.md`](docs/02-technical-design.md)                             | 进程、协议、数据、VM、Worker、Computer Use 与安全设计         |
| [`03-development-plan.md`](docs/03-development-plan.md)                             | 阶段划分、交付顺序与验收口径                                  |
| [`04-user-guide.md`](docs/04-user-guide.md)                                         | 安装、首次启动、VM / 项目 / 任务 / 模型 / 机器人 / 更新排障   |
| [`05-bot-guide.md`](docs/05-bot-guide.md)                                           | 飞书与 QQ 应用创建、凭据、白名单和绑定流程                    |
| [`06-storage-guide.md`](docs/06-storage-guide.md)                                   | 数据根、迁移、备份、恢复与磁盘空间                            |
| [`07-privacy.md`](docs/07-privacy.md)                                               | 本地数据、模型请求、机器人消息与诊断信息边界                  |
| [`11-next-iteration-requirements.md`](docs/11-next-iteration-requirements.md)       | 下一阶段需求对齐：已确认的决定与现状依据                      |
| [`08-onboarding-and-plugin-platform.md`](docs/08-onboarding-and-plugin-platform.md) | 零门槛初始化、默认工作区、内置/用户/AI 插件生命周期与安全边界 |
| [`tests/phase0/`](tests/phase0/README.md)                                           | 高风险技术验证：WHPX、QEMU、Pi、真实模型 CUA                  |
| [`tests/phase2` ～ `phase14`](tests)                                                | 各阶段验收记录、任务集、安全矩阵与未关闭门槛                  |
| [`images/linux/`](images/linux/README.md)                                           | Guest Worker Runtime 安装、systemd 与 cloud-init 资产         |
| [`images/windows/`](images/windows/README.md)                                       | Windows Golden Image 构建、Manifest 与 token 注入             |
| [`images/linux-server/`](images/linux-server/README.md)                             | 服务器版（无桌面）镜像配方、cloud-init 与注册方式             |

阶段 13 的真实 Windows 宿主 + Linux Guest 验收记录见 [`tests/phase13/real-verification-2026-11-12.md`](tests/phase13/real-verification-2026-11-12.md)。

## 🧪 验证与已知边界

当前开发环境已通过 `pnpm check`（lint、typecheck、Vitest、Go test、构建）和阶段 2～14 Smoke。真实 Windows 11 + WHPX 宿主 + Ubuntu Guest 主链路、真实 Router / Worker CUA 与证据校验已有单次验收记录；但单次任务不等于 Computer Use 成功率基线。

明确未实现或未在本环境验证：

- 真实 Windows Guest、Windows ISO Golden Image、WHPX Windows 截图 / 中文输入 / UAC / DPI / 每 VM token 注入仍未验收；Windows 锁屏、UAC、Ctrl+Alt+Del 必须人工处理。
- Windows 干净环境 NSIS 安装、升级和卸载；当前验证了 `win-unpacked` 与 portable 构建。
- 真实飞书 / QQ 应用凭据、平台权限矩阵、网络重推与长时连接稳定性。
- 真实更新源与 Windows 替换 / 回滚实测；回滚替换 `app.asar` 可能受文件锁影响。
- 远程 Relay / 远程 Web / 设备授权 / 端到端加密未实现；只支持本机回环，非回环监听会拒绝启动（出站 SSH 远程执行目标不受影响，也不提供入站 Web 访问）。
- SSH 远程主机目标首版仅支持 Linux x86_64 + glibc ≥ 2.28（要求可用 SFTP、正反向回环 TCP 转发与非 `noexec` 可执行目录），不支持图形桌面 Computer Use、整机电源开关 / 休眠 / 快照 / 镜像操作或项目目录备份，也不支持 AI 插件开发模式（Development Worker）；用户手动启用的普通插件扩展仍在远端 Worker 进程内运行，属于模型可调用代码之外的信任面，需自行审查。键盘交互自动登录只自动应答密码与回显用户名提示，动态口令类 OTP 仍需改用密码档案或密钥/agent。
- 服务器版（无桌面）本地 VM **默认清单已内置 `linux-server-worker` 镜像条目**（复用固定版本官方 Ubuntu 24.04 Cloud Image，按无桌面 cloud-init 配方自动初始化），其清单、表单版本过滤与自检逻辑已有单元测试覆盖；但服务器版在真实 QEMU 上的首次启动 provisioning、配合真实 Worker/Guest 自检的端到端执行，以及带 `browser` 能力档案在真实浏览器上的网页操作，仍需在实机验收环境确认（本文档更新仅做静态代码核对，不替代实机验收结论）。
- Claude Code 适配器只支持直连/离线（SSH 目标 + 直连档案），不支持隧道模式与恢复；强杀进程后对话上下文丢失；真实 CLI 验证只在 Windows 上做了（2.1.358），POSIX 的进程组终止分支未在 Linux 实跑。
- 真实浏览器与打包 Electron 的人工可访问性 / 响应式验收；前端未做路由级代码分割。
- 存储迁移不重写 qcow2 backing file 路径；迁移进度不流式；下载文件锁只覆盖单控制平面进程。
- 共享 VM 不是强安全隔离；同一 VM 上多个项目共享桌面 / 软件 / 系统状态。
- Wayland、长时 soak、真实 Guest 网络边界和跨多控制平面进程的下载协调未验证。

## 🤝 参与与约定

欢迎提 Issue 和 PR。改动前建议先读 [技术设计](docs/02-technical-design.md) 和 [开发计划](docs/03-development-plan.md)，至少跑完：

```bash
pnpm check
go vet ./...
pnpm smoke:phase2     # 或与改动对应的阶段 Smoke
```

如果改到了部署文件、端口、镜像构建参数或配置变量，请同时更新 [用户指南](docs/04-user-guide.md)、[存储指南](docs/06-storage-guide.md)、[`.env.example`](.env.example) 和本文件，避免文档漂移。

## 📄 License

[MIT](LICENSE) © 2026 great-magician-01

---

<div align="center">

**Agent-in-Box** — _让 Agent 住进虚拟机，虚拟机住进你自己的电脑。_

<img src="apps/web/public/logo.svg" alt="Agent-in-Box 图标" width="56">

<sub>用 Electron、NestJS、React、Go 和 QEMU 慢慢搭起来</sub>

</div>
