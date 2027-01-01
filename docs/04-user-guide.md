# Agent-in-Box 用户指南（Linux / Windows）

> 适用版本：0.1.0 阶段 13 代码与自动化构建
> 本文描述当前已实现的行为。真实 Linux/Windows 镜像、模型和机器人凭据仍需按验收环境配置。
> **本轮变更**：单张截图不再能单独证明任务完成；需要文件/进程校验或人工验证。
> 控制台改为 TLS/VeNCrypt 上游连接，关闭观察栏或切换 VM 会立即释放人工 Lease。
> 升级后请重新部署 Guest Runtime（协议 0.2.0）。详见 `docs/09-release-acceptance-and-upgrade.md`。

## 1. 安装与首次启动

1. 在 Windows Host 上运行安装包。当前为 per-user 安装，不需要管理员权限。
2. 确认数据保存目录后，选择服务商或输入网关地址，填写 API Key，拉取并选择模型，点击「验证并保存」。免密网关可勾选「无需 API Key」。没有模型也可跳过，稍后在「设置 → 模型」补配。长期凭据保存在宿主系统安全存储；SSH 直连档案会把密钥传到远端进程内存，见「设置 → Agent 档案」。
3. 默认暂不准备本机虚拟机，不下载镜像。仅使用远程主机时可直接添加 SSH 连接。需要本机虚拟机时，在向导中选择立即准备或稍后从首页开始。模型验证通过不代表机器已就绪。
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

1. 内置默认镜像清单（`DEFAULT_IMAGE_MANIFEST`）**已经包含桌面版和服务器版两个 Linux 条目**，开箱即可在「镜像」页下载，不需要为 Linux 服务器版单独配置 `AGENT_IN_BOX_IMAGE_MANIFEST`：
   - **桌面版**：`ubuntu-24.04-20261017-amd64`（`provisioningProfile = linux-desktop-worker`，列表徽标「桌面版」）。
   - **服务器版（无桌面）**：`ubuntu-24.04-server-20261017-amd64`（`provisioningProfile = linux-server-worker`，列表徽标「服务器版（无桌面）」）。
   - 两者都是清华镜像源上固定版本 `20261017` 的官方 Ubuntu 24.04 Cloud Image（约 621 MB），下载显示进度与速度、中断续传，强制校验大小和 SHA-256，校验不通过不会启用。服务器版以独立的镜像 id 和文件名（`ubuntu-24.04-20261017-amd64-server.qcow2`）注册，由 `ProvisioningService` 按无桌面 cloud-init 配方动态下发初始化数据；服务端严格校验镜像 profile 与版本匹配，不会拿服务器版静默套用桌面版初始化（反之亦然）。`images/linux-server/README.md` 仅作配方参考，不是必须手动准备的文件。
2. Windows Golden Image 仍需通过 `AGENT_IN_BOX_IMAGE_MANIFEST` 指向内部 Manifest。Windows Guest 至少需要 4 GiB 内存和 32 GiB 磁盘，镜像必须来自合法 ISO、评估镜像或内部 Golden Image（构建与 token 注入见 [Windows Guest 资产](../images/windows/README.md)）。
3. 在「虚拟机」页新建表单「创建本地工作环境」中选择「环境类型」（`Linux 桌面版（推荐）` 或 `服务器版（无桌面）`）：
   - 镜像下拉**只列出已下载且校验完成**、且与所选版本兼容的镜像；切换版本会自动选中兼容镜像（也可由所选镜像自动联动版本）。没有匹配镜像时按钮下方会直接写明「请到「镜像」标签页下载「服务器版」Ubuntu 镜像」等指引。
   - 「**创建并启动**」自动创建并启动；「**仅创建**」先建一台保持停止状态的 VM。标题处提示的自动创建启动指创建与电源启动自动完成，系统软件安装由 cloud-init 在后台继续，进度在页面阶段信息中显示。
   - 默认 CPU/内存/磁盘按宿主总内存、可用内存、CPU 核数和宿主内存预留（总内存的 25%，限制在 4～8 GiB）自动推荐，不再在小机器上盲目固定 4 核 8 GiB：桌面版 Guest 内存按预算取 2 / 4 / 8 GiB（服务器版 2 / 4 GiB），vCPU 取 1～4 核，默认磁盘 40 GiB。手动可改范围：vCPU 1～32、Linux 内存 1～64 GiB（Windows ≥4）、磁盘 1～2048 GiB（Windows ≥32）。
   - 创建按钮不可用时**总是显示具体原因**：运行服务（Supervisor）不可用、无匹配的已下载镜像、名称不是 1～64 字符、CPU/内存/磁盘超出范围、Windows 内存/磁盘不达标、或「所选内存 + 宿主系统预留 > 物理内存」（并提示可调小内存或改用服务器版）。
4. 首次向导里选择准备本机环境（或之后从首页/运行环境入口开始一键准备）会自动创建默认 VM（名称「默认工作环境」）并绑定默认项目「我的工作区」，工作目录 `/home/aib-worker/workspace`，与 Worker runtime 约定路径一致；如使用自定义不自动初始化的镜像，请在项目绑定中改成实际可写路径。电源状态与 Guest 健康状态分开显示，`running` 不等于初始化完成或可执行。
5. 停止 VM 使用 ACPI 优雅关机；强制停止可能丢失 Guest 内未保存数据。

### 3.1 自动准备的前置预检（先检查、再下载镜像）

本地 VM 自动准备与模型配置解耦：**缺模型、模型验证失败或只有纯文本模型都不会阻止本地 VM 环境准备**（主会话能否对话按 `conversation_ready` 单独显示；SSH 纯文本任务也可以用纯文本模型）。自动准备按以下顺序执行，未过预检前不会先下载约 621 MB 的镜像：

1. **实时宿主检查（跳过 TTL 缓存）**：重新探测虚拟化/系统支持情况；数据目录可用磁盘 **≥ 20 GiB**、桌面虚拟机要求物理内存 **≥ 6 GiB**。内存不足时明确提示「建议改用服务器版环境或远程 SSH 主机」，存储空间不足时给出清理磁盘或到「存储」设置更换目录的指引。
2. **运行服务与硬件加速核对**：即使本机还是 **0 台 VM** 也会探测 VM Supervisor 是否在线，不会把空列表误判为运行组件健康；用 Supervisor 的主机检查报告核对 QEMU 二进制是否存在（`qemu_unavailable` → 引导 `install_runtime`）以及 WHPX/KVM 硬件加速是否真正可用（`hypervisor_not_ready` → 引导 `enable_virtualization`：提示启用 Windows 虚拟机平台/BIOS 虚拟化并重启后点击重新检查）。
3. **初始化组件资产检查**：确认 Guest cloud-init 运行时资产可用（`guest_runtime_unavailable` → `install_runtime`），通过后才开始下载与校验系统镜像。

### 3.2 初始化失败恢复、暂停重启续做与真实 `execution_ready` 自检

- **失败原因可定位**：Guest 初始化脚本失败时上报的不再是固定字符串 `guest provisioning failed`，而是「失败步骤名（如安装某组件）失败（退出码 N，脚本行 L）」并附带 `cloud-init-output.log` 最近日志尾部和相关服务（Worker / Guest Agent）的 `journalctl` 尾部，已做令牌与敏感路径脱敏并限制长度，直接显示在详情错误信息里。
- **自动恢复一次 + 手动一键重试原 VM**：
  - 自动准备遇到已失败的初始化或卡在 `installing` 超过 30 分钟，会先触发重新初始化；第一次等待 `provisioning_failed` 时会自动重做一次初始化再试。
  - 当 VM 的 `provisioning.state` 为 `failed` 时，详情「概览」会显示「自动初始化未完成」卡片，点 **「重试初始化并启动」**（旁边的「检查运行组件」可跳到运行环境设置）——或者直接点 VM 的「**启动**」按钮——都会进入同一个 `retryProvisioning`。
  - 重试**复用原 VM、原镜像和原磁盘**，不新建 VM、不重复下载镜像，保留原有 token，重置初始化状态，并通过单调递增的 `provisioning_started_at` 生成**新的 NoCloud `instance-id`** 后重启，因此 cloud-init 会真正重新执行 user-data（普通电源启动因 instance-id 已被缓存不会重跑初始化）。并发重复点击会合并成同一次重试。
- **暂停与重启续做**：准备可随时取消/暂停（`cancelled`），已下载镜像和已建资源保留，再次开始从已完成步骤继续；控制平面或桌面应用重启后，数据库里仍为 `running` 的准备流程会自动继续（已记录的资源 id、镜像和 VM 直接复用）。
- **`execution_ready` 必须通过真实能力自检（不再是假就绪）**：「连接 Agent 并进行真实握手与运行自检」阶段会实际验证：
  1. Worker RPC **认证握手成功**且协议兼容，包含 `pi-rpc` 引擎，且 Pi 引擎版本、Session 格式版本与宿主当前构建完全一致；
  2. Guest Agent `version` 接口可连通且协议兼容；
  3. **桌面版额外截取一张真实桌面截图**，确认图形会话已完成登录可截图（服务器版无桌面，按设计跳过截图项）。

  全部通过后才一次性原子写入 `execution_ready` 状态与 VM/绑定资源引用。版本不兼容、缺少 Pi 引擎等确定性错误立即失败并写明具体差异（不重试空转）；握手/截图等暂时性失败会显示「Agent 自检尚未通过，正在重试：…」在自检时限内自动重试，超时进入可重试失败状态，之后可从该步骤继续重试，无需重建 VM。注意：达到 `execution_ready` 只代表「环境可以跑 Worker」，普通看板任务仍会按第 4 节的规则准备或复用 Worker 后执行。

## 4. 项目、任务与 Worker

1. 新建项目并绑定一个或多个执行目标（本地 VM 或 SSH 远程主机），指定工作目录和主目标；绑定目录在任务执行时优先于目标默认目录。
2. 在项目页或任务看板创建任务，填写可验证的目标。任务会持久入队，同一执行目标同时只有一个运行中/待审批/待人工处理任务（跨目标可并发）。任务看板新建任务的 Worker 自动准备规则见 4.1。
3. Worker 可通过三种方式准备：任务看板显式建任务时的后台自动准备（4.1）、项目会话页的「连接并启动 Worker / 启动 Worker」、或 Router 的结构化工具。创建后 Worker 在目标（Guest 或 SSH 远端）内运行，宿主只持有短期 Broker 令牌；云端直连/离线档案（`direct`）是显式例外。
4. 任务看板可按项目、VM、Worker 和状态筛选；任务详情显示 Trace、截图（SSH 目标为命令/文件 Trace）、审批和产物。
5. 完成必须由目标内的文件/进程证据或重新截图验证；模型自述“完成”不会自动把任务置为完成。
6. 取消、重试、批准/拒绝和人工接管都要求明确操作；人工控制台输入会抢占 AI Lease，旧 AI 动作会被拒绝。当前任务的审批与待决事项除了在任务看板处理，也可以直接在 Worker 会话对话页的「待处理审批」面板处理（见 4.2）。
7. 遇到手机扫码、图片 CAPTCHA、发到用户手机的短信/验证器码或 Passkey 等需要本人设备的验证步骤，Worker 会暂停任务并发出通知。普通登录、任务材料中已提供的验证码和确认按钮由 Worker 直接处理。
8. 收到人工处理通知后，在任务详情查看 Worker 提交的截图：二维码可手机直接扫；需要输入时打开实时控制台并“人工接管”（SSH 目标打开独占远程终端）。处理完成后关闭控制台并点击“人工已处理，恢复任务”；任务重新排队，Worker 会继续执行。

### 4.1 任务看板创建任务的 Worker 自动准备（显式用户任务）

- **触发范围**：这条自动准备只挂在用户显式操作的后端路由上——任务看板「新建任务」（`POST /api/v1/tasks`），以及对任务的「重试」（`POST /api/v1/tasks/:id/retry`：任务为 `failed`，或处于 `created`/`waiting_vm`/`waiting_resources`/`queued` 等待入队状态且尚未分配 Worker 时只重新触发准备、**不新建任务行**）和「重新排队」（`POST /api/v1/tasks/:id/requeue`）。Router 的 `create_task` 工具、定时任务规则和 Worker 内部提示路径直接调用 `TaskService`，按它们各自的方式管理 Worker，**不会**触发这套看板自动准备。
- **后台异步、不会卡在创建请求上**：创建接口立即写入任务并返回（响应带初始 `workerProvisioning` 快照），Worker 准备在后台异步执行，慢速 SSH 首次部署或 Guest 握手不会拖死创建任务的 HTTP 请求。前端对**内容未改动**的同一草稿复用同一个 `Idempotency-Key`，网络超时或连点重试会返回原任务并提示「相同任务已存在，已定位到该任务（未重复创建）」。
- **状态、进度与失败重试**：准备状态分为 `preparing`（准备中）、`waiting_dependencies`（等待依赖）、`waiting_vm`（等待目标启动/连接）、`ready`（Worker 已就绪/已认领）、`failed`（准备失败）；阶段标题、说明文字、`action`（`reused`/`created`/`resumed`）和错误原因都会持久化到任务事件（`worker.provisioning_*`）和任务 `latest_summary`。任务详情「概览」的准备横幅在刷新或重启后仍能恢复进度，并显示 **「重试准备 Worker」**（失败时）或 **「重新检查 / 重试 Worker」**（尚未就绪时）。
- **Worker 选择顺序与防重复**（目标已连接运行时）：优先复用同项目同目标上已连接的空闲 Worker（优先同来源会话）或同目标串行队列上的在线 Worker（`reused`）→ 若有 120 秒内刚创建、正在启动接入的 Worker 则先等它接入而不新建 → 把失联的旧记录标为失败后尝试恢复合适的已有受管 Worker（`resumed`；**云端离线会话不支持恢复原会话**，恢复失败会自动进入下一步）→ 最后才创建新 Worker（`created`）；若并发创建撞出「已存在」，会再查一次已连接 Worker 复用。同一任务的并发准备请求在后端合并为一个 Promise，同一 `(项目, 目标)` 上的准备串行排队执行。若任务显式绑定了 `targetWorkerId` 而它不可用且无法恢复，会明确报「目标 Worker 不可用」，不会擅自换成别的 Worker。
- **只自动创建受管（Broker）会话，不自动跑直连离线**：自动新建时若内置默认档案是受管模式（`credentialMode=broker`、`toolPolicy=brokered`、非 `claude-code`）就直接使用；若默认档案被改成了直连/原生离线模式，会自动寻找其他已启用的受管 Pi 档案（其次其他受管档案）。如果一个受管档案都没有，会明确报错「任务看板不会自动创建绕过审批的云端离线会话」，提示到项目页显式启动或配置受管档案——不会替你自动开直连离线或 Claude Code 会话。
- **依赖、后台巡检与超时**：
  - 前置依赖任务全部 `completed` 之前停在 `waiting_dependencies`，横幅写明「依赖完成后将自动准备 Worker」；任务尚未进入 `queued` 时显示「等待进入队列」。
  - 后台每 4 秒巡检一次已登记自动准备、仍未分配 Worker 的待入队任务（每轮最多处理 25 个）：依赖完成、目标连上、任务入队后会自动继续。
  - 准备超过默认 **5 分钟**仍未完成会标为可重试的 `failed`（`provisioning_timeout`，提示点击重试）。
  - **硬失败不做自动死循环**：最近一次准备事件是 `worker.provisioning_failed` 时，自动巡检直接跳过该任务，保留失败横幅等你手动点「重试准备 Worker」发起新一轮；避免环境坏了还每 4 秒重试一次。

### 4.2 启动策略（`manual` / `when_needed`）与审批入口

- **默认策略是 `manual`（手动启动）**，目标没运行/没连接时任务会停在 `waiting_vm`，而不是无条件替你开机或连 SSH：
  - **本地 VM 停止 + `manual` 策略**：状态 `waiting_vm`，横幅写明「当前为手动启动策略；请手动启动虚拟机，启动后将自动准备 Worker」。手动启动后自动巡检接着准备。
  - **SSH 目标未连接 + `manual` 策略，或目标处于手动断开状态（`desired_state=disconnected`，尊重你之前的主动断开）**：状态 `waiting_vm`，横幅提示手动连接 SSH 目标（原因码 `manual_ssh_connect`）。到「设置 → SSH 远程主机」点「连接并准备」，或在「虚拟机 / SSH 执行目标」点连接后，目标变为运行中时巡检会自动继续准备 Worker。
  - **策略改为 `when_needed`（按需启动）**：服务会触发资源调度按策略尝试启动目标——本地 VM 受宿主内存预算和预留约束（内存不足会进入 `waiting_resources` 等资源）；SSH 目标在期望状态允许自动连接时按策略自动连接，随后自动准备 Worker。手动点过「断开」（`desired_state=disconnected`）的 SSH 目标在按需策略下也显示尊重手动断开、请手动连接。
  - 如果任务提示主机未连接，到「虚拟机」页连接这台主机。连接成功后，任务会继续准备。
- **Worker 会话页内直接处理审批与决策**：Worker 对话页在当前任务处于 `waiting_approval` / `waiting_human` 时会显示 **Worker 请求决策确认**（`批准决策` / `拒绝决策`）和待审批操作卡片（`批准操作` / `拒绝操作`，点拒绝后需点 **「确认拒绝」** 二次确认）。处理后直接刷新会话并唤醒 Worker，不必再切回任务看板找审批入口。审批仍受原策略的超时限制约束，请及时处理。

## 5. 主会话（Router）与模型配置

- 主会话是宿主侧 Pi Router，可查询项目/任务/Worker/看板/归档，并通过结构化工具创建和分派任务。
- Router 不拥有 Shell、宿主文件系统、VM 输入或 Supervisor 工具。
- Router 可以复用现有 Worker、新建 Worker、归档空闲 Worker，并在需要时恢复会话；恢复时会注入最新截图和离开期间的环境变化。
- 归档不会删除任务或 Router 历史消息；恢复后仍需重新观察桌面。
- 首次向导和「设置 → 模型」使用同一连接表单。选择预设服务商或填写自定义服务地址，输入 API Key 并选好模型。服务商标识通常无需手填。Base URL 支持 HTTP 与 HTTPS（不能带凭据、查询参数或锚点）；HTTP 会明文传输 API Key，只建议在可信网络中使用。无鉴权网关勾选「无需 API Key」，仅用于隧道模式。
- 模型列表对应 Pi `models.json` 的 `models`。点「拉取模型」会用当前 Base URL 和 API Key 请求 `GET {Base URL}/models`，拉到的模型点击即可加入列表（服务商给出的上下文窗口 / 最大输出会一并带入）；服务商不提供该接口或拉取失败时，照常手动填写模型 ID。把已保存的密钥发往改动后的 Base URL 前会要求确认。每个模型可设置 ID、显示名、推理和图片输入；Computer Use 需要图片输入。展开 Token 上限可填 `contextWindow` 和 `maxTokens`，常见档位有快捷选择，留空沿用 Pi 默认值。
- 出站地址：经宿主 Model Broker 的模型请求、模型验证和模型列表拉取可以访问公网地址、本机回环地址，以及内网 / Tailscale 地址（`10/8`、`172.16/12`、`192.168/16`、`100.64/10`、IPv6 ULA），口径与 SSH 目标一致，所以内网 HTTP 网关（如 `http://192.168.1.20:3000/v1`）可直接作为 Base URL；链路本地（含云 metadata `169.254.169.254`）、组播和保留地址始终拒绝。
- 内置 Pi 默认跟随主会话（Router）。需要不同模型时，可只保存 Worker 默认模型，不改变主会话；清除单独选择后恢复跟随。自定义模型的 Agent 档案仍用自己的模型。Router 空闲时才能切换模型；已有 Worker 需要「切换模型（归档并新建会话）」。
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
| VM 显示运行但控制台黑屏 | 检查 Guest 健康、显示栈和 noVNC 连接；`running` 不等于自检通过，可看自动准备的自检阶段是否通过；必要时查看 Guest Agent 日志 |
| VM 自动初始化失败 / 报具体步骤与脚本行号 | 看详情里的失败步骤、`cloud-init-output.log` 尾部与 journalctl 日志；在详情点「重试初始化并启动」复用原 VM 重新初始化（换新的 NoCloud instance-id），不要急着新建一台 |
| VM 准备卡在运行组件 / WHPX / KVM 提示 | 看状态条给出的动作：`install_runtime` 在「运行环境」设置恢复运行组件；`enable_virtualization` 启用系统虚拟机平台/BIOS 虚拟化并重启电脑后重新检查 |
| 环境就绪自检（`verifying_execution`）未通过 | 版本或引擎不兼容会直接给具体差异（需重建镜像/运行时）；握手、Guest Agent 或截图暂未通过会自动重试，超时可点从此步骤重试 |
| 看板任务停在 `waiting_vm`（等待目标启动/连接） | 默认 `manual` 策略下需手动启动 VM 或手动连接 SSH（尊重手动断开）；连上后自动巡检会继续准备 Worker，也可点「重新检查 / 重试 Worker」立即检查 |
| 看板任务 Worker 准备失败（`provisioning_failed`） | 自动巡检不会对硬失败死循环重试；看横幅里的具体原因（模型/目录/权限/直连档案限制），处理后点「重试准备 Worker」手动发起新一轮 |
| 任务一直等待资源 | 检查 Host Reserve、软预算和正在运行的 VM；降低并发或调整资源策略（`when_needed` 按需启动仍受宿主内存预算约束） |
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

首次连接时，先准备主机地址、用户名和密码或私钥。核对首次连接的主机指纹后，等待远端运行环境安装完成。测试连接成功只表示通过连接检查；请等远程主机就绪后再启动任务。项目单独绑定的工作目录优先于主机默认目录。

**推荐最快路径：一键「连接并准备」**，不必手动理解或逐个创建“档案 → 测试 → 目标 → 连接 → 绑定”五步：

1. 打开 **设置 → SSH 远程主机**（`#/settings/ssh`），在新建/编辑弹窗点 **「连接并准备」**，或对已有档案卡片直接点 **「连接并准备」**。（在「虚拟机」页左侧点 **「添加 SSH 远程主机」** 打开的弹窗标题为「连接远程电脑」，默认勾选「添加后立即连接并部署运行组件（推荐）」，主按钮同样是「连接并准备」。）
2. 表单顶部支持 **粘贴 SSH 命令自动识别填入**，例如 `ssh -p 2222 ubuntu@192.168.1.20`、`ssh -i ~/.ssh/id_ed25519 -o Port=2222 user@example.com`、`ssh://user@host:2222` 或 `ubuntu@192.168.1.20:2222`（支持 IPv6 方括号写法；`ssh://` 链接里内嵌的密码**不会**被提取填入）。只填地址、用户名和密码/私钥即可，端口默认 22，其余高级项（工作目录、超时、审批策略）按需展开。
3. 点「连接并准备」后自动串起完整链路：连接测试与部署预检（遇到未知主机指纹弹 TOFU 框，核对确认后自动重试继续）→ 幂等确保执行目标（不覆盖已有目标配置）→ **后台部署远程运行时并轮询进度**（实时显示上传百分比、隧道与 Agent 握手进度，不再让一个 HTTP 请求扛完约 83 MB 上传后撞 30 秒默认超时）→ 检查/创建远端工作目录 → 编辑器里若选择了「**同时加入项目（可选）**」则自动写入项目绑定。
4. 全部通过后卡片/弹窗显示就绪清单：服务器身份已确认、登录成功、系统环境兼容、工作目录可用、远程运行组件已部署、Agent 已连接（选了项目时还有「已加入当前项目」），以及「远程电脑可以使用了」。中途取消指纹确认不会误报完成或触发 `onCreated`：已保存的档案和目标（如有）保留，弹窗留在原处可直接点「重试连接并准备」（复用已保存档案，不会重复新建同名档案；期间改了表单字段则只提交差量更新）。失败中断后重新连接已上传完成的运行时版本（按内容哈希目录里的 `.complete` 标记识别）会直接复用，不重复上传。

### 12.1 支持范围与前置条件

- 目标系统：Linux **x86_64 (amd64) + glibc ≥ 2.28**（自带的 Node 24 运行时硬性要求 glibc 2.28 及以上，如 Ubuntu 20.04+、Debian 11+、RHEL/Rocky 9+；CentOS 7 的 glibc 2.17 会在预检直接提示版本过低）。musl/Alpine、ARM（arm64/aarch64）等其他架构同样不支持，会在预检明确拒绝，不会留下半装运行时。
- 远端基础工具与 SFTP：POSIX shell、`tar`，以及**真实可用的 SFTP 子系统**（预检会实际打开 SFTP 通道并执行 `realpath` 请求验证，OpenSSH 的 `Subsystem sftp internal-sftp` 即可）。远端不需要预装 Node、Pi、npm，普通隧道模式也不需要 root/sudo（除非你用 root 登录，见下方权限说明）。
- sshd 双向转发要求（预检会真实探测，不再等部署到隧道才报错）：必须同时允许本地正向转发（`direct-tcpip`，宿主连远端 Worker RPC）和反向转发（`tcpip-forward`，远端 Worker 回连宿主模型网关与工作区 Broker）。推荐 `AllowTcpForwarding yes`（至少要同时允许 `local` 与 `remote`），且 `PermitOpen` / `PermitListen` 允许 `127.0.0.1`（回环端口），`GatewayPorts no` 保持关闭即可（只请求远端回环绑定）。远端 `sshd` 默认 `MaxSessions=10` 已足够（隧道控制连接与 ops 连接分离，ops 连接池上限 4）。
- 目录可写、可执行与磁盘空间（预检真实验证）：
  - 远端运行时根目录默认是 `<登录HOME>/.agent-in-box`（可在「目标设置」里用 `remoteRuntimeRoot` 改）。预检会在该目录和目标默认工作目录做真实 `mkdir -p`（测试连接时若目录不存在也会尝试创建空目录）与写入测试，并**实际 `chmod +x` 后直接执行一个临时脚本**来识别 `noexec` 分区（比解析 `mount` 参数可靠，执行完立即删除探测脚本）。若 `$HOME` 所在分区是 `noexec`，请把运行时根改到允许执行的目录。
  - 运行时根目录所在文件系统可用磁盘空间需 **≥ 384 MiB**（Node 运行时 + Pi + 解压暂存需要），空间不足会在预检给出剩余 MB 数并提前中止，不会在传输中途写满磁盘。
- 本机运行时安装包预检：测试连接和连接部署都会先检查本机 `release/remote-worker-runtime/remote-worker-linux-x64.tar.gz`（及清单文件、关键文件校验哈希）是否存在。桌面开发 `pnpm dev:desktop` 会自动打包它；**单独跑 `pnpm dev`（纯浏览器开发）不会自动打包运行时资产**，缺包时预检会明确失败并提示先运行 `pnpm package:remote-worker-runtime`，不再“测试连接绿色成功、首次部署才报找不到包”（详见 `README.md` 开发章节）。
- 权限要求按模式分开看（配置时提前知道，不等到建 Worker 才踩坑）：**普通隧道模式**（默认，`credentialMode=broker`）在远端以你登录的账号执行，**非 root 普通用户即可，不检查也不要求免密 sudo**（只读/变更由档案审批策略管）；用 root 登录会有持续风险提示但普通隧道模式不硬拦。**直连离线模式**（`credentialMode=direct` + `toolPolicy=native`，Claude Code 只能走这种模式）在建 Worker 时会跑严格的专用用户预检：非 root（`id -u` 非 0）、**不能免密执行 `sudo -n true`**、绑定的工作目录**已经存在且可写**，且模型网关不能是「无需 API Key」（`credentialCapability=none` 只允许隧道模式），详见 13.3。
- 网络：支持公网 IP/域名、内网 `10/8`、`172.16/12`、`192.168/16`、Tailscale/CGNAT `100.64/10`、ULA IPv6 和显式回环地址；拒绝链路本地 `169.254.0.0/16`（含云 metadata `169.254.169.254`）与 `fe80::/10`、组播和保留段。域名会校验全部 DNS 答案并直接连接已验证的数字 IP。

### 12.2 建立连接档案与 TOFU 指纹确认

1. 打开 **设置 → SSH 远程主机**（`#/settings/ssh`），新建连接档案：名称、主机、端口（默认 22）、用户名、认证方式、默认远端工作目录（可选；项目绑定目录在任务执行时优先于它）。
2. 认证方式三选一（`authType`）：
   - **密码（`password`）**：保存 SSH 登录密码；同时支持服务端 `password` 和 `keyboard-interactive` 里的密码类提示（如 PAM `Password:`）。
   - **私钥（`private_key`）**：可粘贴 OpenSSH / PEM 私钥，或点「选择私钥文件」读取本地文件——文件选择器**不再限制扩展名**，无扩展名的 `~/.ssh/id_ed25519`、`id_rsa` 可直接选（只上传文件内容到控制平面加密保存，不保存本地路径）。选到 `.pub` 公钥文件或公钥文本时会明确拒绝并提示改用 `-----BEGIN ... PRIVATE KEY-----` 私钥；读取失败也有中文提示而不是静默失败。加密私钥可填「私钥口令」（服务端在保存前就会用 `ssh2` 实际解析私钥和口令做校验，格式错或口令错在保存时即报错）。
   - **SSH Agent（`agent`）**：使用控制平面所在电脑的 ssh-agent（Linux/macOS 的 `SSH_AUTH_SOCK` 或 Windows 的 OpenSSH Authentication Agent 命名管道 `\\.\pipe\openssh-ssh-agent`）里已加载的密钥认证，无需在此保存密码或私钥。请先在本机运行 `ssh-add` 加载密钥并确认 ssh-agent 服务在运行。程序只把本机 agent 用作客户端认证（`agent` 字段），始终 **`agentForward: false`**——agent 不会转发到远端主机被远端使用。
3. keyboard-interactive 与双因素边界（如实说明）：私钥认证的认证方式列表包含 `publickey`、`keyboard-interactive`（如配置了密码也排在后面兜底），因此服务端要求 `publickey,keyboard-interactive` 双因素时，若档案同时存有登录密码可自动继续应答密码提示。交互提示逐个判断：`echo=false` 且文案匹配密码类（`pass(word|phrase)` / `密码` / `口令`）的提示用已保存密码回答，回显的用户名提示自动回答档案用户名（不再受“必须 1～3 个提示”限制）。**一次性验证码 / OTP / 自定义 PAM 提示暂不能自动作答**：遇到无法回答的提示会给出明确错误，包含服务器提示原文片段（已清理控制字符并脱敏）并说明当前自动模式仅支持密码类提示，而不是只给一句笼统的“认证失败”。
4. 凭据保护：密码、私钥和口令在宿主用 AES-256-GCM（随机 IV）加密后存 SQLite，主密钥为配置目录下独立的 `ssh-credentials.key`（POSIX 0600，位于数据根之外）。编辑档案时留空凭据输入框表示保留原值；接口永不回显密文或明文。
   - 这与“模型与 API 配置”里由 Electron `safeStorage` 保护的 Provider Key 不同：SSH 凭据不依赖 Electron `safeStorage`，纯浏览器开发模式也能用。
5. 审批策略：
   - **默认（`non_readonly`）**：只读文件/目录工具与保守白名单只读命令（如 `ls`、`cat`、`grep`、`git status` 等，自动注入 `PAGER=cat` 防止分页器卡住）自动执行；其他 `bash` 与写/改/上传文件需要审批。带重定向、管道、`;`、`$()` 或未知命令一律按变更处理。
   - **全部命令审批（`all`）**：所有 `bash` 和写文件都要审批（只读文件读取仍自动）。
   - **免审批（`none`）**：不弹审批，非只读档案会在 UI 显示强风险提示，请只对完全可信的远端环境开启。
   - **仅只读（`readOnly`）**：档案级硬开关，开启后即使 `commandApproval` 是 `none` 也会拒绝任何写文件与变更命令；开启只读后卡片不会再显示自相矛盾的「免审批（高风险）」告警（顶部统计横幅也只统计非只读的免审批档案）。
6. 超时范围前后端一致：高级项里 `connectTimeoutMs`（连接/握手超时）允许 **3000～60000 ms**（默认 15000），`execTimeoutMs`（单条远端命令超时）允许 **5000～600000 ms**（默认 120000），与后端校验完全一致。连接超时只控制 SSH 握手本身，首次部署的长耗时由后台连接与进度轮询承担，不受 30 秒页面默认请求超时误伤。
7. 点击「测试连接」：
   - 首次遇到未知主机指纹会弹出 **TOFU 确认框**，显示算法（密钥类型）、主机端口与 `SHA256:...` 指纹，并带 **「复制指纹」** 按钮方便与云控制台/带外信息核对。请通过可信渠道核对指纹后点「确认并信任此指纹」；确认后自动重新发起刚才的操作。确认记录保存在数据库 `ssh_known_hosts`（之后指纹变更会被直接拒绝）。本机 `~/.ssh/known_hosts`（含 OpenSSH `|1|` 哈希条目）也会被读取为已信任来源（可用 `AGENT_IN_BOX_SSH_KNOWN_HOSTS` 覆盖路径）。
   - **TOFU 弹窗状态真实同步**：外层「测试连接 / 连接并准备 / 打开终端」按钮在整个确认与自动重试期间保持 `busy` 直到流程真正完成，不会在刚弹出指纹框时就提前变成可点的空闲态。弹窗期间按 Esc 或点取消只取消本次待确认操作（外层已建资源不被当作正常完成回调），确认期间若服务端返回「确认令牌不存在或已过期」，弹窗内会提示取消后重新发起操作以获取最新指纹；组件卸载时挂起的 Promise 也会被正确结算，不会留下永远等待的悬挂请求。
   - **测试状态诚实记录**：只有当平台预检和全部部署预检（glibc 版本、本机安装包、SFTP、正反向 TCP 转发、工作目录、运行时目录可写/可执行/磁盘）都通过时才记录 `last_test_status = "ok"` 并显示「连接与部署预检全部通过」。只要有一项不支持（例如 musl、glibc 2.17、无 SFTP、禁止转发、`noexec`、本机未打包运行时），`supported=false`，数据库里记为 `failed`，列表「最近测试」显示红色「失败」并附原因，结果区下方用逐项清单列出每一项通过/失败明细（SSH 认证与平台信息仍会正常展示，方便区分“登录没问题但部署条件不满足”）。
8. **指纹不匹配（`ssh_host_key_mismatch`）**：如果远端主机密钥已变更（或遭遇中间人），系统只展示期望指纹与实际指纹（附「复制当前实际指纹（用于带外核对）」按钮），**不提供一键信任按钮**（弹窗里没有「确认信任」按钮）。确认是正常重装/轮换后，前往 **设置 → SSH 远程主机 → 已信任主机指纹** 列表删除该主机旧记录，再重新发起连接做 TOFU 确认。注意：如果该主机同时在你本机 `~/.ssh/known_hosts` 里有旧条目，只删数据库记录后本机旧条目仍会被参考，需先确认本机 `known_hosts` 已同步更新。
9. **错误提示与防锁定**：认证失败不再只回笼统一句话——加密私钥未填口令、私钥口令错误、私钥格式无法解析（提示勿用 `.pub` 公钥文件）、`Too many authentication failures`（提示认证尝试过多）、认证超时、密码/密钥不匹配都有对应中文说明。确定性认证失败（`details.reason === "ssh_auth_failed"`）不会在同一连接流程里挨个换其他解析出的 IP 重复尝试，避免触发 sshd `MaxAuthTries` 或 fail2ban 封禁。

### 12.3 添加为执行目标与“启动 / 停止”含义

- **档案与目标的关系（内部实体自动处理）**：一个连接档案最多对应一个执行目标（`target_kind='ssh'`，与本地 VM 并列出现在「虚拟机」列表、项目绑定和会话目标选择里）。手动点「添加为执行目标」会新建目标并出现在「虚拟机」列表；**已经关联过目标的档案不会重复创建，也不会被静默覆盖**——`ensure-target`（如打开远程终端时调用）和内部「连接并准备」遇到已有关联目标直接复用原目标，**绝不改写目标自己的名称或默认工作目录**。手动调 `POST /ssh/targets` 重复添加已关联档案会返回 **409 冲突**并说明未修改现有配置，UI 给出如实提示而不报“新添加成功”。
- **启动（连接）与幂等复用**：点击「连接并准备」「连接目标」，或在会话页启动 SSH Worker 触发 `ensureRunning`：
  - **已健康连接时幂等返回**：`ensureRunning` / `start` 发现目标在本进程内隧道在线且本地 Worker RPC `/healthz` 可达时直接返回当前状态，**不会重新走隧道打开流程**，因此启动同目标的第二个 Worker 不会掐断已有 Worker 正在使用的隧道连接。
  - **首次连接顺序**：先做完整部署预检（glibc ≥2.28、`tar`、本机运行时包、SFTP、正反向 TCP 转发、工作目录与运行时根可写且非 `noexec`、磁盘 ≥384 MiB），全部通过后才按需上传自包含运行时包（约 83 MB，含 Node 24 与 Pi，SFTP 流式上传 + SHA-256 与关键文件哈希校验 + staging 目录自检后原子切换；远端已有相同 `bundleSha256` 目录且带 `.complete` 标记时直接复用只修权限，不重传包）→ 建立本地与反向加密隧道（只绑回环）→ 配置远端 `0600` 令牌与 `supervisor.json` → 启动或复用远端用户态 Supervisor 与 Worker RPC（仅绑远端 `127.0.0.1`）→ 确认握手与当前进程属主匹配后落 `running` / `healthy`。
  - **进度展示与并发合并**：连接过程持久化 `connectionPhase`、`progressMessage`、`progressStep`（`login`/`platform`/`workspace`/`runtime`/`tunnel`/`agent`/`ready`）和 `progressPercent`（上传阶段按百分比映射到 30%～80%）；前端「连接并准备」通过后台连接接口 + 轮询目标状态展示进度，单请求超时不再误伤部署，同一目标并发发起的连接在后端 `inFlight` 中自动合并为同一次部署。
- **停止（断开）与孤儿进程防护**：停止向该目标调度新任务、断开托管连接；默认停止远端托管 Supervisor 与 Worker（`disconnect` 也可传 `stopRemoteWorker: false` 保留远端进程，用于档案端点变更时的无感迁移）。**绝不执行关机、断电或重启远端机器**。
  - 停止/重启远端 Supervisor 时，宿主等待优雅退出的时长覆盖 Supervisor 自身的 8s 子进程组 `SIGKILL` 与 10s 硬退出预算（不再 ~5s 就粗暴只杀 Supervisor 单 PID），随后清理该运行时根 `<stateRoot>/bundles/` 下残留的 `worker-rpc-main.js` 孤儿进程（按 `/proc/<pid>/cmdline` 精确参数匹配，不碰无关进程）。
  - `waitForWorkerRpc` 在握手版本校验通过后，还会核对远端 `status.json` 里的当前 `supervisorPid`、`workerPid` 与实际监听该转发端口的 socket 所属进程，确保响应握手的是本次 Supervisor 的 Worker，而不是仍占着端口、共享同一 token 文件的旧孤儿 RPC（防“假健康”）。
  - 取消进行中的连接：「SSH 执行目标」列表在连接中提供 **「取消连接」**，后端通过递增连接令牌（`connectToken`）让进行中的 `performConnect` 在下一检查点中止并清理隧道，不会取消完又自己变回 `running`。
- **远端 Supervisor 环境（受控传递）**：SSH 非交互命令通道不会加载 `.profile` / `.bashrc`，sshd 默认 `PATH` 常缺少 `~/.local/bin`（Claude Code 原生安装的默认目录）。连接时会用包含 `$HOME/.local/bin` 的受控 `PATH` 探测可选的 Claude Code（`claudeBinary` 及由 `claude --version` 解析出的 `claudeVersion`）与浏览器（`browserBinary`），只把这些校验过的字段写入权限 `0600` 的 `supervisor.json`；Supervisor 再把它们透传为 Worker 的 `AGENT_IN_BOX_CLAUDE_BINARY`、`AGENT_IN_BOX_CLAUDE_VERSION`、`AGENT_IN_BOX_BROWSER_BINARY`，Worker `PATH` 固定包含自带 Node 目录、`$HOME/.local/bin` 和系统目录。宿主机上的同名环境变量或 Supervisor 进程环境不会直接透传给 Worker；Worker 预检/浏览器探针命令也会临时带上 `$HOME/.local/bin`。已运行的 Supervisor 在这些启动配置变化时会先核实并停止旧实例再启动新实例，不会继续复用旧环境。
- 显式「断开 / 停止」后 `desiredState` 为 `disconnected`，不会被空闲策略或看板自动准备强行拉起；若只是异常断线且断开前 `desiredState` 为 `connected`，监控会按退避自动重连（15 秒起，最长退避到 120 秒；认证失败或等待 TOFU 指纹确认不会盲目自动重试）。
- 不支持的能力在 UI 中隐藏并在服务端返回明确错误：快照、休眠/恢复、电源关机、VNC/noVNC、Guest 桌面 Computer Use、镜像重装、项目目录备份与恢复。删除目标只删除本地数据库记录与本地令牌文件，**不会删除远端运行时或远端任何文件**。
- **删除档案后的重绑与目标设置**：
  - 删除连接档案前会先断开其关联目标；目标记录行与历史任务保留，回退为未绑定档案状态（`profile_id` 置空，保留非密 host/port/username 快照）。删除确认文案也已明确告诉你之后可在「重绑档案」里重新绑定。
  - 打开 **设置 → SSH 远程主机 → SSH 执行目标**（只要存在 SSH 目标就显示，包括档案已删除的未绑定目标）：未绑定目标显示 **「重绑档案」** 按钮，已绑定目标显示 **「目标设置」** 按钮（档案卡片上的「目标设置」也可直接打开）。
  - 弹出的 **「目标设置与档案重绑」** 对话框支持修改并保存（`PATCH /api/v1/ssh/targets/:id`）：
    - `name`：目标名称（1～64 字符）。
    - `defaultWorkspacePath`：目标级默认工作目录（留空为 `null`；**项目绑定的工作目录在任务执行时仍优先于此目录**）。
    - `additionalAllowedRoots`：附加允许访问目录（每行或逗号分隔，最多 16 个，安全 POSIX 绝对路径；用来放行 `/srv/data`、`/mnt/share` 等跨根工作区/数据目录，也是文档推荐 `/srv/workspace` 场景的正规配置入口）。
    - `remoteRuntimeRoot`：远端运行时根目录覆盖（留空用默认 `<HOME>/.agent-in-box`；在 `noexec` 分区上运行时改到可执行分区，**下次连接部署时生效**）。
    - `maxToolCalls`：单任务最大远程工具调用数（10～10000，默认 800）；最长执行时间 `maxDurationMs`（界面按 **1～120 分钟**整数编辑，默认 30 分钟）；单次文件传输上限 `maxTransferBytes`（界面按 **1～1024 MiB** 整数编辑，默认 256 MiB）。
    - 保存只做差量更新（未改字段不发请求）；「运行时根目录」改动在下次连接部署时生效。
  - **重新绑定连接档案**：在同一对话框的「绑定连接档案」区选择目标新档案（下拉会**禁用并标注「已绑定其他目标」**的档案，避免选错撞唯一约束）后点「保存目标设置」，内部调用 `POST /api/v1/ssh/targets/:id/rebind`。要求目标处于断开状态（`stopped` 或 `error`；若因上次中断卡在 `starting`/`stopping` 且当前无进行中的连接任务，后端会先自动恢复这些状态再执行重绑）且没有活动任务；若目标当前正在连接/运行，界面会提示先断开再保存档案变更。重绑会更新端点快照并把 `desiredState` 重置为 `disconnected`、清理旧状态缓存，**保留目标原有的默认工作目录**（原目录为空时才用新档案默认目录）。
- **重启控制平面/桌面应用后的状态恢复（不再永久卡「连接中/断开中」）**：
  - `SshTargetRuntimeService` 启动时会主动扫描并恢复残留的中间态：`starting`、`stopping` 行若当前进程没有对应的进行中连接 Promise（包括上次进程被强杀留下的行），会立即重置隧道与内存状态并落回 `stopped`——`desired_state=connected` 且有绑定档案的目标会自动安排稍后自动重连（重启恢复约 1.5 秒后触发），`desired_state=disconnected` 的目标干净停住。
  - 重启前已是 `running` 的目标其内存隧道随进程退出已不存在，启动恢复也会为其安排快速恢复连接（约 1.5 秒后按期望状态重连），而不是干等约 30 秒健康失败计数才重连。
  - 运行时看门狗兜底：没有 `inFlight` 连接但 `starting` 持续超过 4 分钟或 `stopping` 超过 45 秒的行也会被自动恢复到可重试状态；恢复期间不会触碰 `inFlight` 中真正在跑的连接。
  - 监控健康检查对带 `offline` 能力 Worker 的目标在断线保持 `running/unreachable` 时也会继续执行重连计时器（旧代码在 `running` 分支直接跳过导致定时重连永远不触发）；远端 Supervisor 重启后 Worker 会话的重连/恢复由 Worker 侧对账配合完成。
- **档案保存/修改对连接的影响（按字段精确区分，不再保存即断连）**：
  - **零改动保存是纯 no-op**：后端比对所有字段后若没有任何变化直接返回，不更新 `updated_at`、不重新加密凭据、不发变更通知；前端编辑弹窗没有改动字段时干脆不发 PATCH，提示「没有需要保存的修改」。
  - **改名称、默认工作目录、审批策略、只读开关等非连接字段**：不关闭隧道、不关闭 ops 连接池（正在执行的 `bash`/文件操作不被打断），下次工具调用立即按新策略与新目录配置执行（策略每次都从档案行读取）。
  - **只改密码、私钥或私钥口令（凭据轮换）**：**不断开已建立的隧道和正在跑的任务**——已认证的 SSH 会话继续有效，内存 ops 池也保留；后续新建连接（断线重连、新目标连接等）从数据库读取新凭据自动生效。编辑弹窗会明确提示这一点。
  - **只改 host、port 或 username（端点变更）**：对处于 `running` 的目标自动执行优雅迁移——保留 `desired_state=connected`、不杀远端 Worker/Supervisor（`stopRemoteWorker: false, markDesired: false`），重建隧道到期望地址，并因远端 `supervisor.json` 启动配置未变而复用现有 Supervisor；若暂时重连失败且为可恢复的网络错误，按自动重连退避继续。ops 连接池会在端点变更时关闭，后续操作走新地址。编辑弹窗在你改动地址/端口/用户名时会提前显示「将自动重建隧道并尽量复用远端进程，在线会话可能短暂重连」的提示。

### 12.4 项目绑定、会话选目标与模型要求

- **项目绑定与工作目录优先级**：
  - 在项目「设置」标签添加目标绑定并填写远端 POSIX 工作目录（例如 `/home/dev/project` 或 `/srv/workspace`）；表单会自动带出目标/档案的默认工作目录供参考，未设置时需手填合法绝对路径（以单个 `/` 开头、不含 `..`、重复斜杠、反斜杠，长度 ≤240）。
  - **目录解析优先级（文件工具、bash 默认 cwd 与 Pi 进程 cwd 保持一致）**：任务所属项目的绑定目录 `project_vm_bindings.guest_workspace_path` **优先于**目标 `default_workspace_path`（目标默认目录为空时才回退档案默认或登录 HOME）。Pi 进程启动的 cwd、初始系统提示里的工作目录、`contextForTarget` 的 `workspaceRoot`、相对文件路径解析基准和 `bash` 默认 cwd 都是**同一个目录**。`bash` 里传相对 `cwd` 按工作目录解析，且解析后必须在允许根内。
  - **允许根（`allowedRoots`）**：包含生效的 `workspaceRoot`、项目绑定目录、目标默认目录、`/tmp` 以及目标的 `additionalAllowedRoots`（均做词法 `..` 拒绝与 SFTP `realpath` 真实路径双重校验，新文件写入校验最近已存在父目录的真实位置，拒绝符号链接逃逸）。这样落在项目绑定目录里的任务附件、产物和相对路径读写都能正常通过权限检查。
  - **目录可用性预检**：已连接的 SSH 目标在新增绑定或改绑目录时，服务端在写绑定事务**之外**自动 `mkdir -p`（不存在则创建）并验证目录可写，目录不可写直接拒绝本次绑定/修改并保留原目录不变；未连接的 SSH 目标仍然可以先绑定（保持“停止的目标也能绑定”的约定），之后在会话页启动 Worker 前会自动做 `ensureRunning` + 工作目录检查创建，目录有问题在建 Worker 行和启动 Pi 之前就给出明确中文提示，不会等到 `spawn ... ENOENT`。
- **单会话单主机**：会话选择目标时可选本地 VM 或 SSH 目标。**当本次要在 SSH 目标上启动新 Worker 时**，只要该会话已存在挂在**其他目标**上的非归档 Worker（无论那台目标原本是 SSH 主机还是本地 VM——后端判断条件为 `row.target_kind === "ssh" || isSsh`），都会触发「该项目会话已绑定到其他执行主机（单会话单主机）」冲突。前端会话行目标下拉框会**直接禁用并标注**这类冲突选项（选项文字写明「会话已在「<目标名>」运行 Worker」），按钮也禁用并显示占用它的目标名称，不会先部署目标才报冲突；请改用原目标启动或打开对话，或为另一台主机新建会话。同一台目标被多个项目共享时沿用 VM 规则：同一目标同一时间只有一个活动执行任务，跨目标可并发。
- **会话页启动 Worker 的超时与超时对账**：「连接并启动 Worker」调 `POST /api/v1/workers` 时前端超时已放宽到 **10 分钟**（`workerResume` 为 **5 分钟**），并带中文超时提示，不再把浏览器的 `TimeoutError` 原文抛给用户。启动中按钮防连点合并（ref 级 `inFlight` 守卫，不同会话可独立启动），按钮下方轮询目标 `progressMessage` 实时显示部署进度。若请求真的超时返回：后端**不会**因前端断开而取消创建，前端会自动拉取项目 Worker 列表，发现该会话在此目标上已有新 Worker 时直接复用并打开（toast 提示「Worker 已在后台启动完成」），不再盲目重试建出重复 Worker；没找到时给出“后台可能仍在部署、稍后重试会复用环境”的明确提示并刷新 Worker 与目标状态。点击重试时也会先查已有 Worker 再决定是否新建。
- **模型**：SSH 目标没有桌面截图，因此**允许使用纯文本模型**（不必声明 `image` 输入）。Worker 初始提示会明确告知它在远程 Linux 工作区工作，附件会下载到远端任务输入目录并给出远端路径；若任务档案声明了 `browser` 能力，需先满足 13.1 的浏览器预检。桌面电脑 `browser` 以外模型能力按模型自身声明与档案策略校验。
- **运行时与预算**：在「目标设置与档案重绑」弹窗里直接配置 `maxToolCalls`、`maxDurationMs` 和单次文件传输上限 `maxTransferBytes`（见 12.3）。默认模型上下文恢复时不注入桌面截图，而是注入远端工作区摘要。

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
| 测试连接报 `ssh_host_key_untrusted` | 首次连接的正常 TOFU 流程；核对指纹（可用「复制指纹」按钮）后确认即可，确认期间按钮保持忙碌直到自动重试完成 |
| 报 `ssh_host_key_mismatch` | 指纹与已钉住记录不符；确认非攻击且主机确实换过密钥后，到「设置 → SSH 远程主机 → 已信任主机指纹」删除旧记录再重试（同时留意本机 `~/.ssh/known_hosts` 是否仍是旧条目） |
| 报不支持的操作系统 / libc / 架构 / glibc 版本过低 | 目标为 musl（Alpine）、非 x86_64，或 glibc 低于 2.28（如 CentOS 7 的 2.17）；请改用 Ubuntu 20.04+ / Debian 11+ 等带 glibc ≥2.28 的 x86_64 Linux 主机 |
| 「测试连接」显示失败或某预检项打叉，但 SSH 登录成功 | 现在预检会查平台、glibc 版本、本机运行时安装包、SFTP、正向/反向 TCP 转发、工作目录与运行时目录可写可执行（`noexec`）及磁盘（≥384 MiB）。按结果区下方逐项明细修复对应项后重新测试或「连接并准备」，不会再误报绿色「成功」 |
| 提示本机缺少远端 Worker 运行时包（`remote-worker-linux-x64.tar.gz`） | 纯浏览器开发跑的是 `pnpm dev`，它不自动打包运行时资产；运行一次 `pnpm dev:desktop`（会自动打包），或直接执行 `pnpm package:remote-worker-runtime` 后再试 |
| 预检提示 `noexec` 或运行时目录不可写 / 磁盘不足 | 文件系统禁执行时，打开该目标的「目标设置」把 `remoteRuntimeRoot` 改到允许执行的分区（如另一个非 `noexec` 的 `/home/...` 目录）后重新连接；空间不足则清理远端磁盘至至少 384 MiB 可用 |
| 预检提示 `direct-tcpip` 或 `tcpip-forward` 被拒绝 | 远端 sshd 禁用了本地或反向 TCP 转发（`AllowTcpForwarding` 只允许了其中一个方向），或 `PermitOpen`/`PermitListen` 未放行回环。设置 `AllowTcpForwarding yes` 并允许 `127.0.0.1` 回环转发后重试（预检已在部署前提前报出，不会再等到隧道阶段才失败） |
| 目标卡在“连接中 / 断开中”不动或重启应用后状态卡住 | 控制平面启动时会自动恢复残留的 `starting`/`stopping` 并按 `desired_state` 自动重连；等不及或想中止时可在「SSH 执行目标」点「取消连接」，再点「连接目标 / 重试连接」 |
| 编辑档案保存后担心任务中断 | 改名称、策略、工作目录或密码/私钥不会断开现有隧道和运行中任务（密码轮换只作用于后续新连接）；只有改地址/端口/用户名会自动重建隧道并尽量复用远端 Supervisor。完全不改动保存不会触发任何断开 |
| 提示「未绑定连接档案（档案可能已被删除）」或 `profile_id` 为空 | 到「设置 → SSH 远程主机 → SSH 执行目标」找到该目标，点「重绑档案」选择可用的新连接档案保存，再连接即可 |
| 报 `Too many authentication failures` 或反复认证失败 | 确认认证方式、用户名与凭据匹配；使用 `authType=agent` 时确认本机 `ssh-agent` 已启动且已 `ssh-add`（过多 agent 密钥可能触发服务器上限）；确定性认证失败控制平面不会换 IP 重试 |
| 提示交互式输入（如 `One-time verification code` / OTP）无法自动完成 | 当前键盘交互自动模式只回答密码类提示和回显用户名提示，不自动处理动态口令。可改用保存了登录密码的密码认证档案（支持密码型 PAM 与公钥+密码双因素），或改用 ssh-agent / 私钥无交互登录 |
| 任务提示 `human_control_active` | 有人工终端正在接管该目标；关闭对应终端释放 Lease 后，在任务看板对该任务点“重新排队”恢复（会同时触发受管 Worker 检查） |
| 文件读写报“不在允许的目录内” | 路径超出允许根（项目绑定目录、生效工作目录、目标默认目录、`/tmp` 或 `additionalAllowedRoots`）；先确认绑定目录与目标目录是否符合预期，跨目录场景在「目标设置」的 `additionalAllowedRoots` 里加上目标目录 |
| `write`/`edit` 报哈希冲突（CAS） | 文件在读取后被外部修改；让 Worker 重新 `read` 后再 `edit` |
| 命令看起来卡住无输出 | 检查命令是否启动了后台守护进程占用 stdout/stderr 管道；用 `nohup ... >/tmp/x.log 2>&1 </dev/null &` 脱离管道。分页器已由 Broker 注入 `PAGER=cat` 禁用 |
| 忘记主密钥文件位置 / 数据根恢复后 SSH 密码失效 | 主密钥在配置目录 `ssh-credentials.key`（不是数据根里）；若该文件丢失，数据库中的密文无法解密，需在档案页重新填写密码/私钥 |

## 13. 浏览器工具、服务器版 VM 与 Claude Code 适配器

### 13.1 浏览器工具（目标内已装浏览器）

- 在"设置 → Agent 档案"的能力标签里加上 `browser`，用该档案新建的 Worker 就会带上 11 个 `browser_*` 工具（打开、导航、快照、点击、输入、按键、下拉选择、等待、截图、执行脚本、关闭）。
- 工具驱动的是**目标里已经安装的** Chrome / Chromium / Edge（无头模式、独立 profile），不经过宿主，也不额外安装任何东西。**目标里没有浏览器时的行为按目标类型区分**：
  - **SSH 目标（建 Worker 前先硬预检）**：只要 Agent 档案声明了 `browser` 能力（或该会话已持久化的能力集包含 `browser`），创建或恢复 SSH Worker 前会先通过 SSH 探针检测目标内是否存在可执行浏览器（在 `$HOME/.local/bin` 与系统 `PATH` 按下方顺序查找）。找不到浏览器时会**直接阻止创建/恢复 Worker** 并报「该 agent 档案声明了 browser 能力，但远端目标内没有可用的浏览器…请在目标安装浏览器后重试」；探针命令本身执行失败时也会明确报探针错误。最简单的两条出路：① 在目标装好 Chromium/Chrome/Edge 后重试；② 在「设置 → Agent 档案」里把该档案的 `browser` 能力标签去掉，再启动 Worker（SSH 的命令行与文件工具不依赖浏览器）。**系统不会悄悄把 `browser` 从档案能力里删掉降级运行**。
  - **本地 VM**：建 Worker 前不做上述 SSH 浏览器探针；目标里没装浏览器时，Worker 会话可以创建，但调用 `browser_*` 工具时会明确报错目标内没有可用浏览器。
- SSH 连接阶段会按 `chromium`、`chromium-browser`、`google-chrome`、`google-chrome-stable`、`microsoft-edge`、`microsoft-edge-stable` 顺序在 `$HOME/.local/bin` 与系统目录中探测浏览器，把找到的绝对路径作为 `browserBinary` 写入 `supervisor.json` 并传给 Worker 的 `AGENT_IN_BOX_BROWSER_BINARY`；预检探针同样包含 `$HOME/.local/bin`，避免"预检通过但扩展找不到浏览器"的路径不一致。
- 只能打开 `http`/`https` 页面和空白页；截图只能写入工作目录内的普通文件。

### 13.2 服务器版（无桌面）本地 VM

- **内置默认清单已含服务器版镜像，开箱可下载**：`DEFAULT_IMAGE_MANIFEST` 直接包含一条 `provisioning: "linux-server-worker"` 的镜像项：`id = ubuntu-24.04-server-20261017-amd64`，名称「Ubuntu 24.04 LTS 服务器版（无桌面，官方镜像自动初始化）」。它与桌面版使用同一个经阶段 0 验证的官方 Ubuntu 24.04 Cloud Image（版本 `20261017`，清华镜像源 URL、固定大小 `621284352` 与 SHA-256 完全一致），但以独立镜像 id 与文件名 `ubuntu-24.04-20261017-amd64-server.qcow2` 存放，避免与桌面版下载文件冲突；`ProvisioningService` 根据该镜像的 `linux-server-worker` profile 动态生成无桌面 cloud-init 配方。因此无需设置 `AGENT_IN_BOX_IMAGE_MANIFEST` 就能在「镜像」页找到带「服务器版（无桌面）」徽标的条目并下载校验（`images/linux-server/README.md` 仍保留作配方说明，不是前置手工步骤）。
- **创建入口与严格匹配**：在「虚拟机」页「创建本地工作环境」表单把「环境类型」选成 `服务器版（无桌面）`（创建后默认名「我的工作服务器」，默认内存按宿主预算推荐 2 或 4 GiB）。表单镜像下拉只显示 `linux-server-worker`（或无 profile 的普通）已下载 Linux 镜像；若还没下载服务器版镜像，按钮下方会直接提示去「镜像」页下载。后端同样校验：`provisioning=auto` 时，明确带有其他 `provisioningProfile` 的镜像不能用于服务器版（报「所选镜像不支持服务器版（无桌面）自动初始化」，绝不悄悄换成桌面版或错用桌面配方）；无 profile 的普通镜像不自动下发 cloud-init（或提供自定义 Seed 时按自定义 Seed 处理）。
- **自检口径与桌面版一致，仅跳过截图**：服务器版同样走 cloud-init 自动初始化与 `execution_ready` 真实自检（Worker RPC 认证握手、Pi 引擎/Session 版本严格匹配、Guest Agent 协议兼容），只因无桌面而跳过截图自检（`desktopVerified` 为 false）。初始化失败后的「重试初始化并启动」复用原 VM 的机制与桌面版相同。
- 服务器版 VM 没有图形环境：Worker 只能用文件与命令行工具（`filesystem`、`shell`），可以用纯文本模型（不要求 `image` 能力）；Computer Use 与图形控制台不可用——控制台接口会明确报「服务器版 VM 没有桌面，没有图形控制台；请使用 SSH 访问该 VM」，不会回退到桌面版。任务看板新建任务同样适用 4.1 的受管 Worker 自动准备（目标未运行时同样遵守 `manual` / `when_needed` 启动策略）。
- **验证边界（诚实说明）**：仓库单元测试已覆盖内置清单、版本/镜像匹配、表单禁用原因和真实自检逻辑（含跳过截图分支），但服务器版的**真实 QEMU 首次启动 provisioning 与端到端真实任务**仍需在你的实机验收环境里跑一次确认，不能仅凭单元测试绿灯视为实机验收完毕。

### 13.3 Claude Code 适配器（直连/离线）

- 第一个非 Pi 的 Worker 引擎，首版**只支持直连/离线会话**：目标必须是 SSH 远程主机，Agent 档案的引擎选 `claude-code`，并且 `credentialMode=direct`、`toolPolicy=native`；不满足时创建 Worker 会直接报错。隧道（宿主 Broker）模式不支持。纯 Pi 引擎若选择 `direct` + `native` 同样走下面的直连离线预检。
- **直连离线专用用户预检（普通隧道模式不跑这套检查，务必提前准备账号）**：创建直连离线 Worker 前，`runOfflinePreflight` 会在目标上真实执行命令检查并把所有不满足项一次性列出（报「专用用户预检未通过：…」）：
  1. **非 root 用户**：`id -u` 必须非 0（`root` 直接失败，报「当前用户为 root（uid=0）」）；
  2. **不能免密执行 sudo**：执行 `sudo -n true`，若退出码为 **0** 判失败并明确报「**当前用户可免密 sudo**」。**这是云主机新手最容易踩的一点**：Ubuntu 云镜像默认的 `ubuntu` 用户通常自带 `NOPASSWD:ALL` sudo，开 Claude Code / 直连离线必报这一条！检查项是“不能无密码跑通 sudo”（需要密码的 sudo 因 `sudo -n` 非零退出而不会被这一条拦），但出于安全隔离建议为离线任务建一个无 sudo 权限或需密码 sudo 的专用普通用户（例如 `useradd -m -s /bin/bash aibagent`），不要直接拿默认 `ubuntu` 开离线模式。普通隧道模式**没有**这项 sudo 限制，普通 `ubuntu` 账号可直接用。
  3. **工作目录预先存在且可写**：`test -d <项目绑定目录>` 与 `test -w <项目绑定目录>` 都必须通过（直连预检本身不创建目录）。确保先连接过目标并保存过项目绑定目录——已连接目标在绑定/改绑时会自动创建并校验可写；若手工指定了一个尚不存在的全新路径，先连接目标后保存一次绑定或手动在远端 `mkdir -p`。
  - 此外，直连模式要求所用模型网关支持凭据下发（**`credentialCapability=none` 的无鉴权网关禁止创建直连 Worker**，只允许隧道模式）且网关地址通过 `assertDirectGatewayReachable` 出站可达检查；直连凭据（档案子密钥优先，未配则用 Provider 主密钥，界面会明确提示）只放进远端进程内存的回环代理，不落盘给 agent。表单权限说明与这里口径一致。
- 目标主机上需要装有 Claude Code（默认引擎版本 2.1.358；推荐原生安装到 `~/.local/bin/claude`）。SSH 连接时会在 `$HOME/.local/bin` 与系统 `PATH` 中查找 `claude`：找到后把绝对路径 `claudeBinary` 写入 `supervisor.json`（Supervisor 受控传给 Worker 的 `AGENT_IN_BOX_CLAUDE_BINARY`），并执行 `claude --version` 解析出版本号写入 `claudeVersion`（`AGENT_IN_BOX_CLAUDE_VERSION`）；`--version` 失败或输出无法解析时 `claudeVersion` 回退到默认版本 `2.1.358`，找不到 `claude` 时省略这两个字段、不注册该引擎，不影响 Pi。Worker 的 `PATH` 固定包含 `$HOME/.local/bin`，因此直接依赖 PATH 查找也能命中 `~/.local/bin/claude`。网关必须兼容 Anthropic Messages 协议（模型请求经目标内的回环模型代理，只把代理地址与代理令牌交给 CLI）。Worker 使用 Claude Code 自己的工具在目标工作区内执行；离线完成与待决策事项走同一个本地 MCP 桥（`task_complete`、`request_decision`）。
- "引导"（steer）和"跟进"（follow-up）在回合进行中由引擎先收下，当前 CLI 回合结束后按到达顺序逐个执行，都算同一个 Worker 回合，全部结束才结束回合（与 Pi 的排队语义一致）；空闲时两者都会被拒绝（空闲或决策暂停后的跟进由宿主直接开新回合）。
- 取消/超时会先发中断并等 CLI 确认；若 CLI 不响应则强杀进程树，下一次任务用新的 CLI 会话启动——**强杀后该 Worker 的对话上下文会丢失**。宿主不支持恢复离线 Worker（包括 Claude Code Worker），失败的 Worker 请新建。
- 已知限制：POSIX 上的强杀分支没有在 Linux 实跑；目标内没有 Claude Code 时不会注册该引擎；离线 MCP 令牌在目标内可被 Worker 自己的命令行读取（与 Pi 离线相同）。
