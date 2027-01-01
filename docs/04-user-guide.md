# Agent-in-Box 用户指南（Linux / Windows）

> 适用版本：0.1.0 阶段 13 代码与自动化构建
> 本文描述当前已实现的行为。真实 Linux/Windows 镜像、模型和机器人凭据仍需按验收环境配置。
> **本轮变更**：单张截图不再能单独证明任务完成；需要文件/进程校验或人工验证。
> 控制台改为 TLS/VeNCrypt 上游连接，关闭观察栏或切换 VM 会立即释放人工 Lease。
> 升级后请重新部署 Guest Runtime（协议 0.2.0）。详见 `docs/09-release-acceptance-and-upgrade.md`。

## 1. 安装与首次启动

1. 在 Windows Host 上运行安装包。当前为 per-user 安装，不需要管理员权限。
2. 首次启动只需确认或改选数据保存目录，然后选择服务商、填写 API Key 和默认模型。保存时会执行一次最小模型验证；长期凭据保存在宿主 OS 安全存储（Electron `safeStorage`），不会写入 VM。SSH 远程目标上的"直连"（云端离线）档案是显式例外：它会把子密钥或主密钥放进远端进程内存（不落盘），见"设置 → Agent 档案"。
3. 验证通过后直接进入主会话。应用在后台自动准备 QEMU、默认 Linux VM、Guest Runtime 和“我的工作区”；可对话与可执行状态分开显示，任务可以提前排队。
4. 资源、自动启动、敏感操作审批和关闭行为使用安全默认值，可在高级设置中修改。关闭窗口默认继续在托盘运行。
5. 只有虚拟化功能、管理员授权、系统重启、网络或模型配置需要用户处理时，后台状态条才显示对应操作。高级“运行环境”页仍可选择已有 QEMU、查看 Supervisor 和执行恢复。
6. 桌面发布包内置宿主 Router Pi 运行时；普通用户不需要全局安装 Node、Pi 或开发工具。

首次启动后，控制平面在配置目录生成 0600 的 `web-access-key`。浏览器打开本机地址时需要粘贴该密钥；Electron 由 Main 自动登录，Renderer 不接触密钥。

## 2. 数据目录与空间

- 应用配置：Windows `%APPDATA%\AgentInBox`；Linux `~/.config/agent-in-box`；macOS `~/Library/Application Support/AgentInBox`。
- 默认数据根：Windows `%LOCALAPPDATA%\AgentInBox`；首次向导会要求确认或改选。
- 大文件全部位于数据根：`images/`、`downloads/`、`vms/`、`snapshots/`、`artifacts/`、`archives/`、`inbox/`、`backups/`。
- 存储页显示分类占用、可用空间、存储锁和迁移状态。迁移会复制并逐个校验文件、在线备份 SQLite、更新配置；旧目录不会自动删除。
- 备份目录保存数据库迁移前自动备份；默认保留 5 份。

更完整的存储操作见 [存储指南](06-storage-guide.md)。

## 3. 下载镜像与创建 Linux/Windows VM

1. 首次初始化会自动创建默认 Linux VM 和项目绑定；高级“虚拟机”页仍可使用“一键创建 Linux 工作 VM”手动下载并校验版本化 Ubuntu 24.04 Cloud Image、创建 4 vCPU / 8 GiB / 40 GiB VM、启动并通过 cloud-init 安装 XFCE、Guest Agent、Node/Pi 与 Worker。首次初始化通常需要 5～20 分钟，页面会显示当前阶段。
2. 也可以手动下载镜像、创建 VM 后再启动。下载显示进度、速度和错误；中断后重新开始会从已下载部分续传，校验不通过的文件不会启用。
3. 默认 Manifest 只包含 Linux 基线；Windows Golden Image 需要通过 `AGENT_IN_BOX_IMAGE_MANIFEST` 指向内部 Manifest。Windows Guest 至少需要 4 GiB 内存和 32 GiB 磁盘。
4. Linux 项目默认 Guest 工作目录为 `/home/aib-worker/workspace`，与 Worker runtime 的安装目录一致；如使用自定义镜像，请在项目绑定中改为实际路径。
4. VM 电源状态与 Guest 健康状态分开显示。`running` 不等于 Guest Agent 一定健康。
5. 停止 VM 使用 ACPI 优雅关机；强制停止可能丢失 Guest 内未保存数据。
6. Windows 镜像必须来自合法 ISO、评估镜像或内部 Golden Image；构建和 token 注入步骤见 [Windows Guest 资产](../images/windows/README.md)。

## 4. 项目、任务与 Worker

1. 新建项目并绑定一个或多个 VM，指定 Guest 工作目录和主 VM。
2. 在项目页创建任务，填写可验证的目标。任务会持久入队，同一 VM 同时只有一个运行中/待审批/待人工处理任务。
3. Worker 由 Router 或项目页启动；创建后 Worker 在 Guest 内运行 Pi，宿主只持有短期 Broker 令牌。
4. 任务看板可按项目、VM、Worker 和状态筛选；任务详情显示 Trace、截图、审批和产物。
5. 完成必须由 Guest 文件/进程证据或重新截图验证；模型自述“完成”不会自动把任务置为完成。
6. 取消、重试、批准/拒绝和人工接管都要求明确操作；人工控制台输入会抢占 AI Lease，旧 AI 动作会被拒绝。
7. 遇到手机扫码、图片 CAPTCHA、发到用户手机的短信/验证器码或 Passkey 等需要本人设备的验证步骤，Worker 会暂停任务并发出通知。普通登录、任务材料中已提供的验证码和确认按钮由 Worker 直接处理。
8. 收到人工处理通知后，在任务详情查看 Worker 提交的截图：二维码可手机直接扫；需要输入时打开实时控制台并“人工接管”。处理完成后关闭控制台并点击“人工已处理，恢复任务”；任务重新排队，Worker 会重新截图观察后继续。

## 5. 主会话（Router）与模型配置

- 主会话是宿主侧 Pi Router，可查询项目/任务/Worker/看板/归档，并通过结构化工具创建和分派任务。
- Router 不拥有 Shell、宿主文件系统、VM 输入或 Supervisor 工具。
- Router 可以复用现有 Worker、新建 Worker、归档空闲 Worker，并在需要时恢复会话；恢复时会注入最新截图和离开期间的环境变化。
- 归档不会删除任务或 Router 历史消息；恢复后仍需重新观察桌面。
- “设置 → 模型 → 添加服务商”可从预设创建或自定义。填写服务商 ID、协议、Base URL 和 API Key，添加模型后点「保存配置」。Base URL 支持 HTTP 与 HTTPS（不能带凭据、查询参数或锚点）；HTTP 会明文传输 API Key，只建议在可信网络中使用。无鉴权网关勾选「无需 API Key」，仅用于隧道模式。
- 模型列表对应 Pi `models.json` 的 `models`。点「拉取模型」会用当前 Base URL 和 API Key 请求 `GET {Base URL}/models`，拉到的模型点击即可加入列表（服务商给出的上下文窗口 / 最大输出会一并带入）；服务商不提供该接口或拉取失败时，照常手动填写模型 ID。把已保存的密钥发往改动后的 Base URL 前会要求确认。每个模型可设置 ID、显示名、推理和图片输入；Computer Use 需要图片输入。展开 Token 上限可填 `contextWindow` 和 `maxTokens`，常见档位有快捷选择，留空沿用 Pi 默认值。
- 出站地址：经宿主 Model Broker 的模型请求、模型验证和模型列表拉取可以访问公网地址、本机回环地址，以及内网 / Tailscale 地址（`10/8`、`172.16/12`、`192.168/16`、`100.64/10`、IPv6 ULA），口径与 SSH 目标一致，所以内网 HTTP 网关（如 `http://192.168.1.20:3000/v1`）可直接作为 Base URL；链路本地（含云 metadata `169.254.169.254`）、组播和保留地址始终拒绝。
- 保存后分别选择新 Worker 默认模型和 Router 模型。Router 空闲时可“应用并重启会话”，下一次发送使用新模型；已有 Worker 需要“切换模型（归档并新建会话）”。运行中的 Router 不能切换。
- 长期 API Key 只通过桌面应用保存到系统安全存储；编辑时留空沿用已保存密钥，不读取或回显原值。高级设置可调整直连凭据策略和共享密钥引用；替换或删除共享密钥会影响所有引用它的服务商。
- "设置 → Agent 档案"里，`credentialMode=direct`（云端离线）的档案可以单独保存一把子密钥（同样在系统安全存储，引用名 `agent_profile:<credentialRef>`）；未配置子密钥时，直连会把该 Provider 的主密钥交给云端进程，界面会明确标出。Provider 的"凭据能力"标明网关能否签子密钥。

### 插件与 AI 插件开发模式

- “设置 → 插件”可以导入包含 `manifest.json` 的本地插件目录。导入只读取、校验并复制文件，不执行插件；注册版本不可变，启用按项目或 Worker 授权。
- 新建或恢复 Worker 时生成扩展快照；插件变更只影响后续会话，不热替换正在执行的任务。恢复原 Worker 时继续使用其原快照。
- 需要 AI 开发插件时，在插件页选择项目并显式创建 Development Worker。AI 可在 Guest 内使用模板、文件和 Shell 编写插件，并通过内置工具实际执行 `npm test` 后注册。
- “允许 AI 在当前项目自动启用”是创建 Development Worker 时的单独选项。未开启时，AI 只能完成开发、测试和注册，启用由本机用户操作；任何模式都不允许 AI 跨项目或申请任意宿主权限。
- 插件测试代码只在显式授权的 Guest Development Worker 中运行，不在 Electron 或宿主 Control Plane 中执行。插件仍共享该 VM 的系统和项目环境，不构成独立安全沙箱。

## 6. 实时控制台与观察栏

- 应用采用三栏工作区：左侧项目与 Worker 会话，中间 Router/Worker 会话，右侧观察栏默认隐藏。点击顶栏“观察栏”或左侧“观察”可打开。
- 观察栏的“VM 画面”是 **只读观察**：不获取 Execution Lease，也不会向 Guest 转发键盘、鼠标或剪贴板；可以一边观察 Agent 操作，一边保持 AI Lease。
- 只有点击“人工接管”并确认后，才打开交互控制台并获取 human Lease；AI 需要重新获得 Lease 才能继续。
- VM 页面的交互 noVNC 控制台使用回环一次性票据；票据失效后不能继续输入。
- Windows Guest 出现锁屏或 UAC 安全桌面时，AI 截图/输入会被拒绝并返回 `session_locked`/`secure_desktop`，任务进入 `blocked`。请在控制台人工解锁或处理 UAC，然后让 Worker 重新观察；`Ctrl+Alt+Del` 只能人工操作。

## 7. 通知、Web 与桌面

- 通知中心汇总任务、审批、Worker、VM、资源、Router 和机器人事件，支持已读/移除和全部已读。
- Electron 支持托盘状态、启动/停止/重启本地服务、桌面通知、开机启动和更新检查。
- 浏览器只支持本机回环访问。非回环监听会被控制平面拒绝；远程访问需要后续独立 Relay，不是当前功能。
- 文件投递区可拖放上传文件到宿主 `inbox/`；仅上传不会自动复制进 Guest。
- 新建任务时可选择同项目已有投递文件，或直接上传并附加，单任务最多 8 个。任务被 Worker 认领时，文件按声明大小和 SHA-256 传入 `<guest-workspace>/.agent-in-box/tasks/<task-id>/inputs/<序号><扩展名>`（例如 `0.png`）；若工作区路径过长、无法在该 VM 上容纳任务目录，创建时会直接提示缩短工作区路径。不超过 20 MiB 的图片附件同时作为 Worker 图片输入，更大的图片仍作为普通 Guest 附件供 Worker 用本地文件工具读取。任务详情的“产物”页可查看原始文件名和实际 Guest 路径。
- 旧版 Guest Agent 不支持任务文件交换（缺少 `fileTransfer` 能力位）时，带附件的任务会提示升级该 VM 的 Guest Agent 或重建新版镜像，而不是返回模糊的 404 错误。
- Worker 通过 `vm_task_complete` 的 `artifacts` 声明回传文件的实际路径、大小和 SHA-256。完成证据通过后，控制平面先将文件下载到宿主暂存区，重新校验任务绑定与产物哈希后再提交完成状态并原子放入 `artifacts/tasks/<task-id>/<sha256>/<原始文件名>`；中途失败或任务取消会清理临时文件。任务详情可下载或重新校验。
- 任务仍处于创建、排队、执行或等待状态时，其 Inbox 附件不能单独删除；任务失败、阻塞、完成或取消后可删除附件以释放 Inbox 配额，但失败/阻塞任务删除附件后不能再重试或重新排队。字节删除失败时后台清理任务会持续重试，即使附件元数据仍被历史任务引用。机器人通知会发送平台限额内的已校验产物：飞书为非空且不超过 30 MiB，QQ 二进制直传为非空且不超过 5 MiB；其他产物仍可从 Web 下载。

## 8. 更新与回滚

1. 安装版默认从 GitHub Releases 检查更新：启动后 5 秒检查一次，之后每 4 小时再检查。设置 → 通用 可以关闭“自动检查更新”，更新源由安装包或环境变量决定，界面内不可修改（开发测试可指向回环 HTTP）。
2. 发现新版本后会在后台下载并校验 SHA-256（“自动下载更新”默认开启），完成后弹桌面通知；已下载且仍与签名清单一致的安装包会被复用，不会重复下载。失败不会留下可安装文件。
3. **安装前仍需你在 设置 → 通用 点击“安装并重启”并确认**。安装时会停止本地服务，并备份数据库与已安装应用资源；Windows 静默安装完成后自动重启，Linux AppImage 会原地替换自身（旧文件保留为 `.old`）。
4. 更新后启动新版本；如果失败，可在设置页执行回滚。
5. Windows 上运行时替换 `app.asar` 等资源可能受文件锁影响，干净安装环境的升级/回滚仍需按验收清单执行。0.6.0 及更早的版本没有默认更新源，需要手动升级一次才会进入自动更新。

## 9. 诊断与反馈

- 设置页“导出本机诊断报告”会生成 JSON，包含版本、迁移、数据库计数、备份、资源、设置和最近日志。
- 报告可能包含本机路径、错误片段和日志内容，属于潜在敏感信息；分享前请检查。它不会自动上传。
- 控制平面未知错误不会把原始堆栈返回给客户端；请导出诊断报告并查看日志目录。
- 日志目录由托盘/设置页的“打开日志目录”打开；桌面日志自动轮转。

## 10. 常见问题

| 现象 | 排查 |
| --- | --- |
| 浏览器提示需要登录 | 打开配置目录的 `web-access-key`，粘贴到解锁页；不要发送给他人 |
| VM 显示运行但控制台黑屏 | 检查 Guest 健康、显示栈和 noVNC 连接；必要时查看 Guest Agent 日志 |
| 任务一直等待资源 | 检查 Host Reserve、软预算和正在运行的 VM；降低并发或调整资源策略 |
| 任务失败并提示 `control_plane_restarted` | 控制平面重启导致 Worker 回合中断，属于安全失败；确认桌面状态后重试或恢复 Worker |
| 更新下载失败 | 检查 Manifest HTTPS、大小、SHA-256 和网络；失败文件不会安装 |
| 磁盘空间不足 | 在存储页清理下载缓存；迁移到非系统盘前先确认目标空间 |

## 11. 当前明确限制

- Linux 全链路验收构建仍需要真实 QEMU/WHPX、Golden Image、Pi/模型和机器人凭据验收。
- Windows Guest 代码与自动化主链路已落地，但真实 Windows ISO 安装、WHPX Windows Guest、截图/中文输入/UAC/锁屏/DPI、真实 Pi/模型和每 VM token 自动注入仍待验收。
- Windows 锁屏、UAC 安全桌面、Ctrl+Alt+Del 和激活界面必须人工处理；产品不绕过这些系统安全机制。
- Wayland、远程 Relay、真实更新源和长时稳定性不属于本构建已验证范围。
- 同一 VM 上的多个项目不构成强安全隔离；共享桌面/软件/系统状态会互相影响。
- Computer Use 的成功率取决于模型、镜像和任务；不要用模型自述代替结果验证。

## 12. SSH 远程主机（执行目标）

SSH 远程主机是与本地 QEMU VM 并列的一等执行目标：Worker（Pi）直接运行在远端 Linux 主机上，项目绑定、会话选目标、任务队列、审批、Trace/回放、产物回收与人工控制台都与本地 VM 共用同一套闭环。

### 12.1 支持范围与前置条件

- 目标系统：Linux **x86_64 (amd64) + glibc**（有 systemd 或无 systemd 的容器/精简系统均可）。musl/Alpine、ARM 等其他架构会在“测试连接 / 启动”预检时明确提示不支持，不会留下半装运行时。
- 远端基础工具：POSIX shell、`tar`；SFTP 由 OpenSSH 提供（`Subsystem sftp internal-sftp` 即可）。远端不需要预装 Node、Pi、npm，也不需要 systemd 或 root/sudo（除非你用 root 登录）。
- sshd 转发要求：允许 TCP 转发（`AllowTcpForwarding yes` 或至少允许 local+remote），且 `PermitOpen` / `PermitListen` 允许 `127.0.0.1:*`（或对应回环端口），`GatewayPorts no` 保持关闭即可（我们只请求远端回环绑定）。远端 `sshd` 默认 `MaxSessions=10` 已足够（隧道控制连接与 ops 连接分离，ops 连接池上限 4）。
- 网络：支持公网 IP/域名、内网 `10/8`、`172.16/12`、`192.168/16`、Tailscale/CGNAT `100.64/10`、ULA IPv6 和显式回环地址；拒绝链路本地 `169.254.0.0/16`（含云 metadata `169.254.169.254`）与 `fe80::/10`、组播和保留段。域名会校验全部 DNS 答案并直接连接已验证的数字 IP。

### 12.2 建立连接档案与 TOFU 指纹确认

1. 打开 **设置 → SSH 远程主机**（`#/settings/ssh`），新建连接档案：名称、主机、端口（默认 22）、用户名、认证方式（密码或私钥，可填私钥口令）、默认远端工作目录。
2. 凭据保护：密码、私钥和口令在宿主用 AES-256-GCM 加密后存 SQLite，主密钥为配置目录下独立的 `ssh-credentials.key`（POSIX 0600，位于数据根之外）。编辑档案时留空凭据输入框表示保留原值；接口永不回显密文或明文。
   - 这与“模型与 API 配置”里由 Electron `safeStorage` 保护的 Provider Key 不同：SSH 凭据不依赖 Electron `safeStorage`，纯浏览器开发模式也能用。
3. 审批策略：
   - **默认（`non_readonly`）**：只读文件/目录工具与保守白名单只读命令（如 `ls`、`cat`、`grep`、`git status` 等，自动注入 `PAGER=cat` 防止分页器卡住）自动执行；其他 `bash` 与写/改/上传文件需要审批。带重定向、管道、`;`、`$()` 或未知命令一律按变更处理。
   - **全部命令审批（`all`）**：所有 `bash` 和写文件都要审批（只读文件读取仍自动）。
   - **免审批（`none`）**：不弹审批，UI 显示强风险提示，请只对完全可信的远端环境开启。
   - **仅只读（`readOnly`）**：档案级硬开关，开启后即使 `commandApproval` 是 `none` 也会拒绝任何写文件与变更命令。
4. 点击“测试连接”：首次遇到未知主机指纹会弹出 **TOFU 确认框**，显示算法与 `SHA256:...` 指纹。请通过带外方式核对指纹后确认；确认记录保存在数据库 `ssh_known_hosts`（之后指纹变更会被直接拒绝）。本机 `~/.ssh/known_hosts`（含 OpenSSH `|1|` 哈希条目）也会被读取为已信任来源（可用 `AGENT_IN_BOX_SSH_KNOWN_HOSTS` 覆盖路径）。
5. **指纹不匹配（`ssh_host_key_mismatch`）**：如果远端主机密钥已变更（或遭遇中间人），系统只展示期望指纹与实际指纹，**不提供一键信任按钮**。确认是正常重装/轮换后，在“主机密钥管理”列表中删除该主机的旧记录，再重新测试并做 TOFU 确认。

### 12.3 添加为执行目标与“启动 / 停止”含义

- 在档案上点击“添加为执行目标”（或“确保目标存在”）会生成一个 `target_kind='ssh'` 的目标，出现在“虚拟机”列表与项目绑定对话框中，带 SSH 徽标。
- **启动（连接）**：连接 SSH → 预检系统/架构/glibc/`tar` → 按需通过 SFTP 流式上传自包含运行时包（约 83 MB，含 Node 与 Pi，带大小、SHA-256 与关键文件哈希校验，按内容哈希目录原子激活）→ 启动或复用远端用户态 Supervisor 与 Worker RPC（仅绑远端 `127.0.0.1`）→ 建立本地转发与两条反向隧道 → 确认 Worker RPC 握手支持 `workspace_broker`。远端状态默认放在 `<登录HOME>/.agent-in-box`，可在目标设置中改 `remoteRuntimeRoot` 与附加允许根目录。
- **停止（断开）**：停止向该目标调度新任务、断开托管连接；远端托管 Worker 进程会被优雅停止（仅对 `/proc/<pid>/cmdline` 精确匹配核实过的 Supervisor PID 发送信号）。**绝不执行关机、断电或重启远端机器**。
- **远端 Supervisor 环境（受控传递）**：SSH 非交互命令通道不会加载 `.profile` / `.bashrc`，sshd 默认 `PATH` 常缺少 `~/.local/bin`（Claude Code 原生安装的默认目录）。连接时会用包含 `$HOME/.local/bin` 的受控 `PATH` 探测可选的 Claude Code（`claudeBinary` 及由 `claude --version` 解析出的 `claudeVersion`）与浏览器（`browserBinary`），只把这些校验过的字段写入权限 `0600` 的 `supervisor.json`；Supervisor 再把它们透传为 Worker 的 `AGENT_IN_BOX_CLAUDE_BINARY`、`AGENT_IN_BOX_CLAUDE_VERSION`、`AGENT_IN_BOX_BROWSER_BINARY`，Worker `PATH` 固定包含自带 Node 目录、`$HOME/.local/bin` 和系统目录。宿主机上的同名环境变量或 Supervisor 进程环境不会直接透传给 Worker；Worker 预检/浏览器探针命令也会临时带上 `$HOME/.local/bin`。已运行的 Supervisor 在这些启动配置变化时会先核实并停止旧实例再启动新实例，不会继续复用旧环境。
- 显式停止后 `desiredState` 为 `disconnected`，不会被空闲策略自动拉起；若“按需自动启动”策略开启，新排队的任务可以触发自动连接。
- 不支持的能力在 UI 中隐藏并在服务端返回明确错误：快照、休眠/恢复、电源关机、VNC/noVNC、Guest 桌面 Computer Use、镜像重装、项目目录备份与恢复。删除目标只删除本地数据库记录与本地令牌文件，**不会删除远端运行时或远端任何文件**。删除连接档案前会先断开其目标，目标保留非密端点快照，之后可“重新绑定”到其他档案（需目标处于停止状态且无活动任务）。

### 12.4 项目绑定、会话选目标与模型要求

- 在项目设置中添加目标绑定，填写远端 POSIX 工作目录（例如 `/home/dev/project` 或 `/srv/workspace`）；该路径与 `/tmp` 及目标配置的 `additionalAllowedRoots` 构成文件工具的允许根（同时做词法与 SFTP `realpath` 校验）。
- **单会话单主机**：会话选择目标时可选本地 VM 或 SSH 目标；如果一个项目会话已经有某台非归档 SSH 主机上的 Worker，不允许再把新 Worker 挂到另一台 SSH 主机（避免跨机文件上下文混淆）。同一台目标被多个项目共享时沿用 VM 规则：同一目标同一时间只有一个活动执行任务，跨目标可并发。
- **模型**：SSH 目标没有桌面截图，因此**允许使用纯文本模型**（不必声明 `image` 输入）。Worker 初始提示会明确告知它在远程 Linux 工作区工作，附件会下载到远端任务输入目录并给出远端路径。
- **运行时与预算**：可在目标高级设置中配置 `maxToolCalls`、`maxDurationMs` 和单次文件传输上限 `maxTransferBytes`。默认模型上下文恢复时不注入桌面截图，而是注入远端工作区摘要。

### 12.5 AI 工具、审批、Trace 与产物闭环

远端 Pi 启动时带 `remote_workspace` 能力（关闭内建工具 `--no-builtin-tools`），由 `workspace-extension.js` 提供同名覆盖工具：

| 工具 | 是否写 `cua_actions` Trace | 默认审批 |
| --- | --- | --- |
| `read`、`ls`、`find`、`grep`（只读文件/目录） | 否（避免刷爆 Trace，仍校验根目录/预算） | 自动（`readOnly` 也允许） |
| 白名单只读 `bash` | 是 | 自动（`all` 模式下仍需审批） |
| 其他 `bash`、`write`、`edit`（带哈希 CAS） | 是（执行前先落 `pending_approval`，完成后回写最终状态） | 需审批（`none` 除外） |
| `push_file`（把同项目 Inbox 或任务附件上传到远端） | 是 | 需审批（`none` 除外） |
| `pull_file`（把远端允许根内文件下载到宿主受管目录） | 只读下载，登记 `ssh_file_transfers` 审计 | 自动（受路径根与 `maxTransferBytes` 限制） |
| `task_complete` | 走完成校验与任务状态机 | 由证据校验决定 |

- `push_file` 只允许传**当前项目 Inbox** 或**当前任务已附加**的文件，模型无法用它读取宿主任意文件；`pull_file` 下载到宿主 `<数据根>/remote-downloads/<taskId>/...`，模型只拿到下载元数据而非大段 base64，前端通过需登录的 `GET /api/v1/ssh/downloads/:id/content` 下载。
- 审批详情展示脱敏后的命令、路径或写入预览（写入内容预览有长度截断）；批准后会重新检查任务绑定、Lease 和策略再执行。拒绝、取消或客户端断开都会中止/清理对应审批和远端进程，不会留下永久 `pending_approval` 行。
- 变更命令通过远端 `exec-runner.mjs` 在独立 POSIX 进程组（`setsid`）中运行：超时、人工接管或取消时对整个进程组先 `SIGTERM` 后 `SIGKILL`，stdout/stderr 以流式 NDJSON 回传给 Pi。
- 完成校验：远端不支持桌面截图证据，`task_complete` 只接受 `file`（大小 + SHA-256 + `realpath` 根目录校验）和 `process`（核对 `/proc` 精确进程名）证据。声明的 `artifacts` 文件会经 SFTP 流式下载并核对哈希后放入宿主任务 Artifacts（也可在任务看板手动添加产物或重试）；证据连续 3 次不合格会阻塞任务。

### 12.6 交互式终端与人工独占接管

1. 在“虚拟机”页打开 SSH 目标的控制台（或会话观察栏点击显式接管），会打开 xterm 交互终端（编码按原始字节传输，支持中文/全屏 TUI 如 `vim`、`htop`）。
2. 打开终端前，系统先建立独立 SSH 连接与 PTY（这一步如果 TOFU/认证失败，不会影响正在运行的 AI 任务）；PTY 就绪后才获取 human Execution Lease（30 秒 TTL，每 10 秒自动续期），随后立即中止该目标正在执行的 AI 远程命令，并把该目标上 `running`/`waiting_approval` 的任务置为 `blocked`，错误码 `human_control_active`。
3. 人工终端使用完全独立的 `ssh2.Client`，不占用 AI 隧道控制连接或 ops 连接池；关闭终端窗口（或在弹窗中点关闭）会释放 WebSocket 与 human Lease。Lease 续期异常或连接断开时输入立即失效，旧控制台不会误删新 Lease。
4. **恢复 AI**：处理完后关闭终端释放 Lease，再在任务看板对该任务执行 **“重新排队”**（`POST /api/v1/tasks/:id/requeue`，清空阻塞状态回到队列；若 Worker 已归档可先恢复 Worker），任务重新被认领后 Worker 恢复会话继续执行。终端键盘输入与屏幕输出**不写入数据库 Trace**（Trace 只记录 AI 的工具动作）。

### 12.7 常见故障排查

| 现象 | 原因与处理 |
| --- | --- |
| 测试连接报 `ssh_host_key_untrusted` | 首次连接的正常 TOFU 流程；核对指纹后确认即可 |
| 报 `ssh_host_key_mismatch` | 指纹与已钉住记录不符；确认非攻击且主机确实换过密钥后，在主机密钥管理中删除旧记录再重试 |
| 报不支持的操作系统 / libc / 架构 | 目标为 musl（Alpine）或非 x86_64；请改用 glibc x86_64 Linux 主机或容器 |
| 连接成功但启动卡在隧道 / `forwardIn` 失败 | sshd 禁用了 TCP 转发，或 `PermitListen`/`PermitOpen` 未放行 `127.0.0.1`；调整 sshd 配置后重试 |
| 任务提示 `human_control_active` | 有人工终端正在接管该目标；关闭对应终端释放 Lease 后，在任务看板对该任务点“重新排队”恢复 |
| 文件读写报“不在允许的目录内” | 路径超出项目绑定工作目录、`/tmp` 或 `additionalAllowedRoots`；调整目标允许根或换路径 |
| `write`/`edit` 报哈希冲突（CAS） | 文件在读取后被外部修改；让 Worker 重新 `read` 后再 `edit` |
| 命令看起来卡住无输出 | 检查命令是否启动了后台守护进程占用 stdout/stderr 管道；用 `nohup ... >/tmp/x.log 2>&1 </dev/null &` 脱离管道。分页器已由 Broker 注入 `PAGER=cat` 禁用 |
| 忘记主密钥文件位置 / 数据根恢复后 SSH 密码失效 | 主密钥在配置目录 `ssh-credentials.key`（不是数据根里）；若该文件丢失，数据库中的密文无法解密，需在档案页重新填写密码/私钥 |

## 13. 浏览器工具、服务器版 VM 与 Claude Code 适配器

### 13.1 浏览器工具（目标内已装浏览器）

- 在"设置 → Agent 档案"的能力标签里加上 `browser`，用该档案新建的 Worker 就会带上 11 个 `browser_*` 工具（打开、导航、快照、点击、输入、按键、下拉选择、等待、截图、执行脚本、关闭）。
- 工具驱动的是**目标里已经安装的** Chrome / Chromium / Edge（无头模式、独立 profile），不经过宿主，也不额外安装任何东西；目标里没有浏览器时，工具会明确报错"目标内没有可用的浏览器"，会话本身照常运行。SSH 目标会在建 Worker 时先探测一次。
- SSH 连接阶段会按 `chromium`、`chromium-browser`、`google-chrome`、`google-chrome-stable`、`microsoft-edge`、`microsoft-edge-stable` 顺序在 `$HOME/.local/bin` 与系统目录中探测浏览器，把找到的绝对路径作为 `browserBinary` 写入 `supervisor.json` 并传给 Worker 的 `AGENT_IN_BOX_BROWSER_BINARY`；预检探针同样包含 `$HOME/.local/bin`，避免"预检通过但扩展找不到浏览器"的路径不一致。
- 只能打开 `http`/`https` 页面和空白页；截图只能写入工作目录内的普通文件。

### 13.2 服务器版（无桌面）本地 VM

- 在"虚拟机"页创建 VM 时把"版本"选成"服务器版（无桌面）"。它需要一份注册为 `linux-server-worker` 的镜像；选了别的镜像会明确报错，不会悄悄换成桌面版。镜像要求见 `images/linux-server/README.md`，仓库不自带服务器版镜像。
- 服务器版 VM 没有图形环境：Worker 只能用文件与命令行工具（`filesystem`、`shell`），可以用纯文本模型；Computer Use 与实时控制台不可用，请求会明确返回"桌面不可用"，不会回退到桌面版。
- 目前只做了单元测试验证，真实镜像上的首启 provisioning 与 Worker 启动仍需在验收环境确认。

### 13.3 Claude Code 适配器（直连/离线）

- 第一个非 Pi 的 Worker 引擎，首版**只支持直连/离线会话**：目标必须是 SSH 远程主机，Agent 档案的引擎选 `claude-code`，并且 `credentialMode=direct`、`toolPolicy=native`；不满足时创建 Worker 会直接报错。隧道（宿主 Broker）模式不支持。
- 目标主机上需要装有 Claude Code（默认引擎版本 2.1.358；推荐原生安装到 `~/.local/bin/claude`）。SSH 连接时会在 `$HOME/.local/bin` 与系统 `PATH` 中查找 `claude`：找到后把绝对路径 `claudeBinary` 写入 `supervisor.json`（Supervisor 受控传给 Worker 的 `AGENT_IN_BOX_CLAUDE_BINARY`），并执行 `claude --version` 解析出版本号写入 `claudeVersion`（`AGENT_IN_BOX_CLAUDE_VERSION`）；`--version` 失败或输出无法解析时 `claudeVersion` 回退到默认版本 `2.1.358`，找不到 `claude` 时省略这两个字段、不注册该引擎，不影响 Pi。Worker 的 `PATH` 固定包含 `$HOME/.local/bin`，因此直接依赖 PATH 查找也能命中 `~/.local/bin/claude`。网关必须兼容 Anthropic Messages 协议（模型请求经目标内的回环模型代理，只把代理地址与代理令牌交给 CLI）。Worker 使用 Claude Code 自己的工具在目标工作区内执行；离线完成与待决策事项走同一个本地 MCP 桥（`task_complete`、`request_decision`）。
- "引导"（steer）和"跟进"（follow-up）在回合进行中由引擎先收下，当前 CLI 回合结束后按到达顺序逐个执行，都算同一个 Worker 回合，全部结束才结束回合（与 Pi 的排队语义一致）；空闲时两者都会被拒绝（空闲或决策暂停后的跟进由宿主直接开新回合）。
- 取消/超时会先发中断并等 CLI 确认；若 CLI 不响应则强杀进程树，下一次任务用新的 CLI 会话启动——**强杀后该 Worker 的对话上下文会丢失**。宿主不支持恢复离线 Worker（包括 Claude Code Worker），失败的 Worker 请新建。
- 已知限制：POSIX 上的强杀分支没有在 Linux 实跑；目标内没有 Claude Code 时不会注册该引擎；离线 MCP 令牌在目标内可被 Worker 自己的命令行读取（与 Pi 离线相同）。
