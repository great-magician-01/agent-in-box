# 下一阶段需求对齐记录

> 文档状态：需求对齐记录（2027-01-01）。本文只记录已确认的需求、决定和现状依据，不包含实施计划、阶段排期或代码改动。

## 1. 文档目的与范围

- 记录 2026-12-31 至 2027-01-01 期间就下一阶段迭代方向确认的需求与决定。
- 依据基线：`main` 分支提交 `600a05a`（2026-12-31）。文中的 `文件:行号` 引用均在该提交上核对过。
- 覆盖：Router 定位、Worker 引擎与 Agent 档案、执行目标、云端离线、离线授权、模型凭据、内存调度。
- 不覆盖：实施顺序与阶段排期（尚未决定）、具体网关产品的子密钥能力核实。
- 本文不修改 `docs/01`～`docs/10` 的结论。如与既有文档冲突，以本文为准，并另行修订对应文档。
- **每节都标了确认状态**。"用户确认"是本人在对话中明确表达或选定的；"建议"是据此给出的方案，尚未逐条确认。

## 2. 背景

项目思路源于"给一个云电脑能操作的 bot"，但不照抄。已确认的整体形态：

- 外部有一个 Router 直接与用户沟通。Router 可以建虚拟机，或连接云服务、本地服务器。虚拟机桌面版或服务版均可；云服务和本地服务是服务器版 Linux。
- 目标内可部署一个或多个 agent，由 Router 直接沟通；agent 执行具体操作：Computer Use、浏览器、编码或其他。
- Router 的技术路线确定为基于 Pi 改造；Worker agent 不固定是 Pi。

## 3. 需求与确认状态

| 需求 | 确认状态 |
| --- | --- |
| 3.1 Router 定位与能力 | 用户确认（原始需求） |
| 3.2 Worker 引擎与 Agent 档案 | 用户确认核心项；档案其余字段与解析顺序是建议 |
| 3.3 执行目标 | 用户确认 |
| 3.4 云端离线 | 用户确认档位、边界（Worker 跑到 `task_complete` 即止）与启动验收；机制清单是建议 |
| 3.5 离线授权 | 用户确认策略与执行强度；具体清单与落地细节是建议 |
| 3.6 模型凭据 | 用户确认"网关多种混用、云端独立调用模型"；分级方案是建议 |
| 3.7 内存调度 | 用户提出问题；方案是建议，未逐条确认 |

### 3.1 Router：定位是"另一个我"

确认状态：用户确认。

Router 绝对不只是对话和任务的中转。它的定位是用户的助理助手，甚至"另外一个我"。

确认的能力要求：

- **怎么拍板**：Router 要知道如何决策。除非常重大的决策必须由本人拍板，其余按本人的决策原则决策。内置最基本的决策原则，并有学习机制，从日常对话中了解本人的决策原则，最终按本人的脾气和喜好决策。
- **什么算做好**：从一开始就有最基本的验收标准，并逐渐学习对齐本人的验收标准。先对齐再做：需求之前先由 Router 自己或调用 agent 做调研，确认能实现到什么程度，最终实现到该程度。
- **少量对话**：Router 与本人尽量少量对话；Worker 不追求一次对话。Router 基于实际情况拆分任务，交给一个 agent 一个对话、或多个对话、或多个 agent 多个对话；中间流转由 Router 负责，可以要求 Worker 自己写交接；Router 对结果负责。
- **效果与成本**：Router 要知道怎么做才能做到最好（效果最好，或效果与成本最佳的节点）。Worker 没达到应有效果时，Router 主动要求其改进。

保持不变的边界：Router 没有宿主 Shell、宿主文件系统、VM 输入或 Supervisor 接口。

现状依据：

| 现状 | 依据 |
| --- | --- |
| Router 是宿主 Pi 进程，18 个查询与调度工具 | `services/control-plane/src/router/router-tool.service.ts:58`、`services/control-plane/src/router/router-extension.ts:4` |
| 系统提示词只有 7 行调度规则，没有决策原则、验收标准或记忆 | `services/control-plane/src/router/router-runtime.policy.ts:5` |
| 只有网页和机器人两个人工入口，任务完成后不会自主介入 | `services/control-plane/src/router/router.controller.ts:33`、`services/control-plane/src/bots/bot-command.service.ts:404` |
| 工具里没有"建 Worker"；建任务与分派不能指定 agent 或模型 | `services/control-plane/src/router/router-tool.service.ts:444`、`services/control-plane/src/router/router-tool.service.ts:506` |
| `task_completion` 等事件触发类型已声明，只实现了定时触发 | `packages/protocol/src/task-rules.ts:10`、`packages/protocol/src/task-rules.ts:53` |
| 数据库没有决策原则、记忆、验收标准表 | `services/control-plane/src/persistence/migrations/` |
| Router 恢复只靠最近 4000 字对话摘要 | `services/control-plane/src/router/router-runtime.policy.ts:51` |
| 完成只做证据校验（文件、进程或人工），没有验收标准实体，Router 不审查结果 | `README.md:49` |

### 3.2 Worker 引擎与 Agent 档案

确认状态：用户确认核心项；其余是建议。

用户确认的：

- Worker 可以和 Router 用同一个网关和同一个模型，但不强制完全一样。
- 要能选择是否使用某个 agent。
- 要能在本地单独配置该 agent 的网关和模型，默认和 Router 一样。
- agent 不固定是 Pi；可自由配置网关和 key 的 agent 都能用，包括 Pi、Claude Code、Codex、DeepSeek Harness 等。
- 支持同时使用多个 agent。同一模型下，不同 agent 的实现效果不同。

建议的（未逐条确认）：

- 档案的其余字段：能力标签、工具策略、成本档位、内存预估。
- 模型来源的解析顺序：任务或 Worker 显式指定 → agent 档案 → Router 的网关和模型。
- 停用语义：不再被选中新建 Worker；已有 Worker 跑完当前任务。

现状依据：

| 现状 | 依据 |
| --- | --- |
| `WorkerEngine` 接口中立，并预留了引擎注册表 | `packages/agent-runtime/src/index.ts:131`、`packages/agent-runtime/src/index.ts:149` |
| 宿主建 Worker 写死 `pi-rpc`，握手要求引擎版本等于 Pi 1.5.1 | `services/control-plane/src/workers/worker-runtime/create.ts:143`、`services/control-plane/src/workers/worker-runtime/create.ts:162`、`services/control-plane/src/workers/worker-runtime/create.ts:210` |
| Guest 运行时入口直接构造 Pi 引擎 | `packages/agent-runtime/src/worker-rpc-main.ts:23` |
| RPC 服务端按 Pi 版本校验会话 | `packages/agent-runtime/src/worker-rpc-server.ts:442` |
| Provider 可配多条（baseUrl、API 类型、凭据、模型白名单、启用） | `services/control-plane/src/models/model-provider.service.ts:47` |
| 默认选择只有 `worker` 和 `router` 两个槽；不指定时 Worker 回落到 `worker` 槽，不是 Router | `packages/protocol/src/models.ts:43`、`services/control-plane/src/models/model-provider.service.ts:81` |
| 单个 Worker 可覆盖 provider 与 model，落库并可切换 | `services/control-plane/src/workers/worker-runtime/create.ts:105`、`services/control-plane/src/persistence/schema.ts:100`、`services/control-plane/src/workers/worker-runtime.service.ts:277` |
| Broker 令牌按 Worker 绑定 provider 与 model | `services/control-plane/src/models/model-token.service.ts:82` |

### 3.3 执行目标

确认状态：用户确认。

- 本地 VM：桌面版已有；服务器版（无桌面）待补。
- 云服务器与本地服务器：SSH 远程 Linux 目标已是一等执行目标（`tests/phase15/summary.md`）。
- agent 在目标内执行 Computer Use、浏览器、编码或其他。
- 浏览器能力：`browser` 已在能力类型中声明，尚无实现（`packages/agent-runtime/src/index.ts:11`）。

2027-01-01 补充确认（用户选定）：

- 本地 VM 服务器版（无桌面）：按全链路补齐——创建与镜像 profile、调度、Worker 能力集、模型校验、提示词、Computer Use 明确拒绝；验证范围是单元测试，不含真实镜像验收。
- 浏览器能力：走"目标内已装浏览器 + CDP"，不新增依赖；目标里没有可用浏览器时明确报错，不回退到宿主浏览器。
- 第一个非 Pi 适配器：Claude Code，首版范围只含直连/离线（见第 5 节）。

### 3.4 云端离线：宿主离线时，在跑的任务继续跑完

确认状态：用户确认"在跑的任务继续跑完"，确认边界为"Worker 跑到 `task_complete` 即止，不含 Router 的验收返工、重试和交接"，并确认"验收在下次 Router 启动时进行"；机制清单是建议，未逐条确认。

边界定义：

- **继续的**：派发时已经在执行的那个 Worker 回合——它自己的模型调用和工具循环，直到它调用 `task_complete` 并把证据落在云端。
- **等宿主的**：Router 的验收审查与返工（follow-up、steer、retry）、交接给别的 agent、需要审批的动作、人工接管。任务状态也不动：Worker 自报完成不等于任务完成，验收在下次 Router 启动时进行（用户确认），通过后才核验证据、落状态。
- **不包含**：云端自己接新任务。本地 VM 的行为不变，继续走宿主 Broker 和逐条审批。
- 若一个目标被 Router 拆成多个任务，只有正在执行的那个继续，其余本来就要等 Router。

这里的"任务"指"当前正在执行的 Worker 回合"：Worker 跑到调用 `task_complete` 为止，Router 的验收返工、重试、交接都不在其中，要等宿主恢复。**这一边界已确认（2027-01-01）。** Worker 跑完即可，验收留到下次 Router 启动时做（用户确认）。

建议要补的机制（细节待设计）：

1. **模型直连**：云端 agent 用不随宿主续期的凭据直接出网。
2. **工具本地化**：云端 agent 用自己的原生工具，不再回调宿主；代价是离线期间没有逐条审批，所以任务要在派发时预授权（见 3.5）。
3. **断线不判死**：隧道断开时宿主不再把任务判死，而是标成"失联"，保留会话和任务。
4. **远端磁盘事件日志**：事件、产物、证据留在云端本地，宿主恢复后补拉。现有内存环形缓冲不够。
5. **离线预算**：失联期间的最大时长、步数或成本上限；沿用现有 Computer Use 的步数、时长、无进展保护，再加一个失联总时长上限。超限则 agent 停在安全点等宿主。
6. **重连对账**：重连同一会话、补拉事件、重新签发令牌和租约、由宿主核验完成证据后落状态，不重复执行。
7. **目标侧自治**：宿主离线时，内存准入由远端按本地策略执行。
8. **启动验收**（用户确认）：Worker 离线自报完成的任务进入持久的"待验收"状态；下次 Router 启动时逐条按验收标准核对证据，通过才落 `completed`，不通过则走返工或升级。待验收清单必须持久化，不能只存在内存里；此时云端不可达则保持待验收并重试。这依赖 3.1 的验收标准与验收审查能力。

   现状：Router 会话是收到第一条消息时才创建的（`services/control-plane/src/router/router-runtime.service.ts:331`、`services/control-plane/src/router/router-runtime.service.ts:444`）；任务状态里没有"待验收"或"失联"（`packages/protocol/src/common.ts:33`）；完成要求 Worker 调用 `task_complete` 并附远程证据（`services/control-plane/src/workers/worker-runtime.policy.ts:57`）。建议：有待验收项时自动拉起 Router 会话，不等用户先发消息。

现状依据：

| 现状 | 依据 |
| --- | --- |
| 模型走 SSH 反向隧道到宿主 Broker；Broker 只监听回环 | `services/control-plane/src/ssh/ssh-tunnel.service.ts:201`、`services/control-plane/src/ssh/ssh-target-runtime.service.ts:648`、`services/control-plane/src/models/model-broker.service.ts:91` |
| 工具全部回调宿主 Workspace Broker（Pi 以 `--no-builtin-tools` 运行） | `packages/agent-runtime/extensions/workspace-extension.js:14` |
| Broker 令牌 5 分钟有效，由宿主每 30 秒续期 | `services/control-plane/src/models/model-token.service.ts:68`、`services/control-plane/src/workers/worker-runtime/claim.ts:192` |
| 隧道一断，宿主把目标标成 stopped；worker tick 看到非 running 就把任务置为 Blocked，不自动重放 | `services/control-plane/src/ssh/ssh-target-runtime.service.ts:893`、`services/control-plane/src/workers/worker-runtime/claim.ts:175` |
| 事件缓冲是内存里的 1000 条或 32 MB，溢出后重连只收到 `stream_gap` | `packages/agent-runtime/src/worker-rpc-server.ts:316`、`packages/agent-runtime/src/worker-rpc-server.ts:377` |
| 会话注册在 Worker RPC 进程内存里 | `packages/agent-runtime/src/worker-rpc-server.ts:276` |

由此产生的两个已知限制：

- 离线期间云端 Worker RPC 进程崩溃，等于本次任务中断。Pi 会话文件保留，宿主恢复后由 Router 决定重试还是恢复。
- 没有磁盘事件日志时，长时间离线后内存缓冲已溢出的部分无法找回。

### 3.5 离线授权

确认状态：用户确认策略（工作区内自主，危险动作暂停）和执行强度（专用系统用户 + agent 权限模式）；以下清单与落地细节是定义和建议。

策略：**工作区内自主，危险动作暂停**。

- **工作区**：项目在该目标上绑定的工作目录（SSH 目标的 `guest_workspace_path`）。agent 进程的工作目录就是它（`packages/agent-runtime/src/pi-engine.ts:217`）。
- **离线期间可自主**：
  - 在工作区内读、写、改、删文件，包括本地 git 操作。
  - 在工作区内运行命令（构建、测试、格式化）。
  - 读工作区外的系统只读内容（工具链、文档）。
  - 直连网关调模型。
- **暂停等宿主（危险动作）**：
  - 对外发送：邮件、消息、提交到外部服务、`git push`、对外 API 写操作。
  - 花钱：付款、下单、订阅。
  - 不可逆删除：工作区外删除、工作区内整目录删除、删库、清 git 历史。
  - 改凭据：SSH 密钥、token、密钥文件、网关配置。
  - 提权与系统改动：`sudo`、改系统配置、装卸系统级软件。
  - 读工作区外的敏感文件（私钥、token、其他项目的私密数据）。
- **暂停的语义**：agent 停在安全点，把"需要宿主决定的事项"（要做什么、为什么、影响）写进远端事件日志，不再继续。宿主恢复后，这条事项变成 Router 的一个待决策项：批准就 follow-up 继续，拒绝就取消。离线期间不做不可逆的事。

执行强度：**专用系统用户 + agent 权限模式**，加事后审计。

- **专用用户**：云主机上建一个专用系统用户，SSH 档案直接用它登录，不需要 sudo。可写范围只有两处：项目工作区，和远端运行时状态目录（默认 `~/.agent-in-box`，存会话、日志、运行时包；`services/control-plane/src/ssh/ssh-target-runtime.service.ts:591`、`services/control-plane/src/ssh/ssh-target-runtime.service.ts:617`）。其余靠系统权限挡住。
- **预检**（建议）：目标开启"直连/离线"时，宿主连接后检查——登录用户不是 root、不能 sudo、工作区可写、工作区外不可写。不满足就拒绝开启离线模式，降级为隧道模式（宿主离线会中断）。
- **agent 权限模式**：每个引擎适配器启动时设置各自的权限或沙箱模式；危险动作规则写进提示词；暂停事项写进远端事件日志。
- **事后审计**：宿主恢复后按远端事件日志核对离线期间的动作。
- **凭据**：主密钥或子密钥只在这个专用用户的进程内存里，不落盘。

### 3.6 模型凭据

确认状态：用户确认"网关多种混用"和"云端独立调用模型"；以下分级方案是建议，未逐条确认。

建议方案：

- 长期密钥的持久化仍然只在宿主（OS 安全存储）。"直连"档案是显式例外：会话期间凭据会进入云端 agent 的进程内存（不落盘），"长期密钥从不进入目标"这条原则不再成立。这一变化需要在安全矩阵里单独写明。
- **凭据能力是每条 Provider 的属性**（可签子密钥、只有主密钥、无鉴权），不是全局开关。档案选"直连"时按该 Provider 的能力决定云端拿什么，并在界面上标出来。
- **子密钥第一版手动建**：用户在网关后台建一个限额、限模型、限期的子密钥，填进档案。自动签发以后再做，因为它要在宿主存网关的管理凭据，权限比模型密钥大。
- **只有主密钥的网关**：云端拿主密钥，只留在进程内存，靠离线授权范围和网关侧总配额兜底；界面明确标"此档案把主密钥交给了云端"。
- **宿主回环上的本地模型**：不支持直连，云端够不着；这类任务标成"依赖宿主"，宿主离线会中断。
- 一个云端 agent 一次只用一个档案、一个网关，不在一个会话里混多个网关。
- **用量统计缺口**：直连的调用不经过宿主 Broker，`model_requests` 看不到，只能靠 agent 自报（不可信）或网关自己的用量接口；成本要靠网关侧配额来控。

查到的各类网关子密钥能力（来自搜索结果摘要，未逐页打开，见第 6 节）：

| 网关类型 | 受限子密钥能力 | 云端拿什么 |
| --- | --- | --- |
| 聚合/中转（New API、One API 系） | 令牌可限额度、过期时间、可用模型、IP | 受限子密钥 |
| 自建 LiteLLM | 虚拟密钥：预算、模型限制、有效期；需要 Postgres 和 master key | 受限子密钥 |
| OpenAI 官方 | 项目密钥可设作用域、过期时间、月度硬支出上限，可经 Admin API 创建 | 受限子密钥 |
| Anthropic 官方 | 工作区密钥；工作区月度限额仍在早鸟预览；没有单密钥限额 | 工作区子密钥，限额粒度粗 |
| 本地推理（Ollama、vLLM、llama.cpp） | Ollama 没有鉴权；vLLM 和 llama.cpp 只有一个静态密钥 | 只能走隧道 |
| 其他官方 API（如 DeepSeek） | 没查到子密钥能力（未核实，不代表没有） | 暂按主密钥处理 |

### 3.7 内存调度

确认状态：用户提出问题（"内存有限，怎么基于内存做 agent 调度"）；以下方案是建议，未逐条确认。

建议方案：

- **目标级遥测**：VM 由 Guest Agent、SSH 目标由远端 Supervisor 上报总内存、可用内存、各 agent 进程占用，形状统一。
- **档案里的内存预估**：先填经验值，跑过真实任务后用实测 P95 替换。各 agent 的实际占用目前没有实测数据，第一步要先量。
- **准入**：在一个目标上启动 agent 前，要求"可用内存 − 目标保留 ≥ 预估"；不够则任务等待，或由 Router 换到有余量的目标。内存由此成为"选哪个节点"的一个输入。
- **压力处置**：先归档空闲 Worker（释放进程，之后可从归档摘要恢复），再休眠空闲 VM，再停止准入并通知。倾向不打断正在执行的任务（见第 4 节）。
- **目标保留量**：每个目标可配，和宿主保留一样。
- **硬限额**：倾向先做准入和回收，不设硬限——硬限会把正在干活的 agent 直接杀掉。
- **宿主离线时**：由远端执行准入，否则离线期间可能把云端机器跑爆。

现状依据：

| 现状 | 依据 |
| --- | --- |
| 资源管理器每 5 秒采样宿主内存（Linux 读 MemAvailable） | `services/control-plane/src/resources/resource-manager.service.ts:51`、`services/control-plane/src/resources/resource-manager.service.ts:106` |
| 预算 = 软预算或总内存减宿主保留；已分配是运行中 VM 的配置内存之和，不是实际占用 | `services/control-plane/src/resources/resource-policy.ts:49`、`services/control-plane/src/resources/resource-policy.ts:80` |
| 开 VM 要同时满足预算和宿主可用内存；不够则任务进入 `waiting_resources` | `services/control-plane/src/resources/resource-policy.ts:151`、`services/control-plane/src/resources/resource-manager.service.ts:359` |
| 空闲 VM 在没有任务、Worker、租约时超时休眠 | `services/control-plane/src/resources/resource-manager.service.ts:417` |
| 自动启动和空闲休眠默认关闭 | `services/control-plane/src/settings/defaults.ts:15` |
| Guest 心跳只报状态、版本、桌面可用性、运行时长，没有内存 | `internal/guestagent/server.go:347` |
| SSH 目标的内存字段存 0；自动连接不看资源 | `services/control-plane/src/ssh/ssh-target-runtime.service.ts:249`、`services/control-plane/src/resources/resource-manager.service.ts:205` |
| 远端 Supervisor 的状态只有 pid、状态、重启次数 | `packages/agent-runtime/remote/supervisor.mjs:171` |
| Worker 服务单元没有任何内存限制 | `images/linux/worker-runtime/agent-in-box-worker.service` |
| Worker 自动归档按空闲时间（默认 30 分钟），不是按内存压力；归档会停掉 Guest 里的会话进程 | `services/control-plane/src/settings/defaults.ts:34`、`services/control-plane/src/workers/worker-runtime/archive.ts:278`、`services/control-plane/src/workers/worker-runtime/archive.ts:60` |
| 每个目标同一时刻只有一个执行者 | `docs/01-product-solution.md` 第 6.3 节 |

## 4. 可调默认值（未逐条确认）

| 项 | 暂定默认 |
| --- | --- |
| 档案的模型来源 | 跟随 Router |
| 停用 agent | 只影响新建 Worker |
| 内存紧张时 | 不打断正在执行的任务 |
| 离线总时长上限 | 2 小时 |

## 5. 未决事项

- **实施顺序与阶段排期**：尚未决定。曾建议先做 Router 负责制，再做多 Agent 引擎，最后补执行面；未确认。
- **第一个非 Pi 适配器**：已定（2027-01-01，用户选定）：Claude Code，首版只支持直连/离线会话；隧道（宿主 Broker）模式不在首版范围。
- **实际使用的网关产品**：需要产品名单，才能核实子密钥能力（见 3.6）。
- **离线预算的具体阈值**：时长、步数、成本的默认值待定。
- **各 agent 的实测内存占用**：待测。
- **非 Pi 引擎的凭据映射**：远端 Supervisor 现在给的是 Pi 专用精简环境（`packages/agent-runtime/remote/supervisor.mjs:99`），每个适配器要自己把凭据和网关地址翻译成该 agent 的配置。

## 6. 外部信息来源与可靠性

以下资料均来自搜索结果摘要，没有逐页打开核对。实现前要对实际使用的产品和版本确认。

| 主题 | 来源 |
| --- | --- |
| Claude Code 非交互模式（`claude -p --output-format stream-json`、`--resume`、Agent SDK） | [转载官方文档](https://github.com/djscheuf/agentic-dev-ecosystem-template/blob/main/.agents/skills/claude-code/ref/headless-and-sdk.md) |
| Codex 非交互模式（`codex exec --json`、沙箱、会话续接） | [OpenAI 文档](https://developers.openai.com/codex/noninteractive) |
| DeepSeek Harness（`dsh` headless 模式、开发者预览） | [官方博客](https://deepseek.ai/blog/deepseek-harness-open-source-claude-code-alternative)、[命令参考](https://deepseekdsh.com/guides/commands) |
| New API 令牌能力 | [New API 文档](https://www.newapi.ai/zh/docs/guide/feature-guide/user/token) |
| LiteLLM 虚拟密钥与预算 | [LiteLLM 文档](https://docs.litellm.ai/docs/proxy/budgets) |
| OpenAI 项目密钥（作用域、过期、支出上限） | [API 参考](https://developers.openai.com/api/reference/typescript/resources/admin/subresources/organization/subresources/projects/subresources/api_keys/methods/update) |
| Anthropic 工作区与限额 | [工作区文档](https://platform.claude.com/docs/en/manage-claude/workspaces)、[限额接口](https://platform.claude.com/docs/en/api/http/beta/organization/spend_limits/create) |
| 本地推理的鉴权能力 | [第三方整理](https://docs.tokios.com/zh/guides/add-api-keys-to-local-models) |

## 7. 修订记录

| 日期 | 变更 |
| --- | --- |
| 2027-01-01 | 初版：记录已确认的需求、决定与现状依据 |
| 2027-01-01 | 确认 3.4 的任务边界：Worker 跑到 `task_complete` 即止，不含 Router 的验收返工、重试和交接 |
| 2027-01-01 | 确认验收时机：Worker 跑完即可，验收在下次 Router 启动时进行 |
| 2027-01-01 | 确认 3.3 的三项执行面方案：服务器版本地 VM 全链路（单元测试验证）、浏览器走目标内已装浏览器 + CDP、第一个非 Pi 适配器选 Claude Code 且首版只做直连/离线 |
