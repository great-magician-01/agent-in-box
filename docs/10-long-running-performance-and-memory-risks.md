# 长期运行性能与内存风险问题清单

## 1. 文档目的

记录 Agent-in-Box 在长期运行、持续任务调度、VNC 控制台连接和 Worker 反复归档等场景下，可能出现的卡顿、内存上涨及资源滞留问题。

本文只关注运行时表现，不讨论项目文件数量、依赖数量或安装包体积。

## 2. 审查范围与限制

- 审查基线：`perf/project-wide-optimizations`，提交 `c241baa`。
- 覆盖范围：Web 前端、Electron 主进程、控制平面、Agent Runtime，以及相关 Go 后台组件。
- 审查方式：静态、只读代码审查。
- 未执行：长时间压力测试、Heap Snapshot、CPU Profile、事件循环延迟测量和实际慢客户端测试。
- 因此，本文中的“风险”“可能”描述代码机制与触发条件，不表示已经在运行环境中复现故障。

### 总体判断

当前最值得优先处理的是：

1. 控制平面每 5 秒物化全部历史任务和 Worker；
2. VNC 下游缺少背压和缓冲上限；
3. Worker 归档后，Guest RPC 层仍保留会话记录和事件环。

第一项主要形成周期性卡顿和临时内存分配；后两项在特定条件下可能造成内存持续增长。

## 3. 问题汇总

| 编号 | 优先级 | 问题 | 主要影响 | 性质 |
| --- | --- | --- | --- | --- |
| PERF-001 | P1 | 资源调和反复读取全部历史任务和 Worker | 周期性卡顿、数据库与 GC 压力 | 随历史总量增长，不是典型泄漏 |
| PERF-002 | P1 | VNC 画面转发缺少下游背压 | 慢客户端下发送缓冲和 RSS 增长 | 条件性无界缓冲 |
| PERF-003 | P1 | 归档后 SessionRecord 和事件环继续驻留 | Guest 内存随归档会话数累计 | 单会话有界、总会话数无界 |
| PERF-004 | P2 | 概览页事件刷新放大为宿主探测和目录扫描 | 进程启动、磁盘 I/O、CPU 和 GC 压力 | 条件性重复工作 |
| PERF-005 | P2 | Pi 归档和恢复读取完整会话文件 | 操作期间内存峰值和停顿 | 瞬时峰值，操作后可回收 |
| PERF-006 | P2 | Worker 调度重复查询 VM 和队列 | 固定数据库查询放大 | 随活跃 Worker 数增长 |
| PERF-007 | P3 | 若干按历史 ID 留存的小型 Map 未完全清理 | 极缓慢的内存增长 | 单项较小、长期累计 |
| PERF-008 | P3 | Electron 主进程同步写入每条日志 | 日志集中输出时桌面主进程停顿 | 同步 I/O，不是内存泄漏 |

## 4. 高优先级问题

### PERF-001：资源调和反复读取全部历史任务和 Worker

#### 问题描述

资源管理器默认每 5 秒执行一次调和。`buildReport()` 对 `tasks` 和 `workers` 的查询没有时间、状态或数量限制，会将全部记录转换为 JavaScript 对象。

一轮 `reconcileOnce()` 中：

1. 开始时调用一次 `buildReport()`；
2. 返回前通过 `report()` 再计算一次；
3. 开启空闲休眠时，`suspendIdleVms()` 又读取一次全部任务和 Worker。

任务历史保留服务只清理 `task_events` 和 `project_activities`，不删除 `tasks` 本体，因此每轮开销会随累计任务数增长。

#### 触发条件

- 控制平面持续运行；
- 历史任务或 Worker 数量不断增加；
- 开启空闲休眠时，全量读取次数进一步增加。

#### 影响

- BetterSqlite3 同步查询占用 Node.js 事件循环；
- 大结果集带来对象分配、数组扩容和垃圾回收压力；
- 历史越长，周期性停顿越明显；
- 防重入标志只能避免任务重叠，不能降低单轮成本。

#### 代码位置

- `services/control-plane/src/resources/resource-manager.service.ts:101-110`
- `services/control-plane/src/resources/resource-manager.service.ts:133-137`
- `services/control-plane/src/resources/resource-manager.service.ts:170-172`
- `services/control-plane/src/resources/resource-manager.service.ts:193-205`
- `services/control-plane/src/resources/resource-manager.service.ts:346-360`
- `services/control-plane/src/persistence/database.ts:83-92`
- `services/control-plane/src/persistence/services/task-retention.service.ts:69-73`

#### 判断

这是确定的 O（历史任务数 + 历史 Worker 数）查询和对象分配路径。旧结果之后可以被回收，所以不应直接称为内存泄漏。

#### 建议方向

- 资源报告只读取计算所需的状态和字段；
- 能在 SQLite 内完成的计数、分组和极值计算，不物化全部历史行；
- 同一轮调和复用一份快照，避免重复构建报告；
- 空闲休眠只读取运行中 VM 所需的活跃任务和 Worker 摘要。

#### 验证建议

构造不同规模的历史任务和 Worker，记录每轮调和耗时、SQL 耗时、事件循环 P95/P99 延迟、GC 时间及堆分配。重点验证成本是否仍随已结束历史记录数量线性增长。

---

### PERF-002：VNC 画面转发缺少下游背压

#### 问题描述

VNC 上游收到数据后直接调用 `websocket.send()`，没有：

- 检查 WebSocket `bufferedAmount`；
- 等待发送回调或消费进度；
- 暂停上游 Socket；
- 设置下行缓冲高水位或断开策略。

浏览器完成 RFB 握手前，代码还使用 `Buffer.concat([pendingUpstream, chunk])` 累积上游数据，没有显式容量上限。正常协议流程下，握手阶段通常不是主要风险；持续画面转发阶段的下行缓冲更值得关注。

#### 触发条件

- VM 屏幕持续变化并产生连续画面流量；
- 浏览器标签页挂起、网络变慢或客户端停止消费；
- 上游仍有数据，因此上游 Socket 空闲超时未必能终止连接。

#### 影响

- WebSocket 内部发送队列持续增长；
- 控制平面的 `external`、`arrayBuffers` 和 RSS 上涨；
- 缓冲、复制和垃圾回收可能进一步造成控制平面卡顿。

#### 代码位置

- `services/control-plane/src/vms/console.service.ts:236-241`
- `services/control-plane/src/vms/console.service.ts:283-294`
- `services/control-plane/src/vms/console.service.ts:336-347`

可对照已有保护：

- `services/control-plane/src/events/events.service.ts:211-233`

普通事件 WebSocket 已有 8 MiB 缓冲阈值，并在连续跳过三次后断开；VNC 转发没有等效机制。

#### 判断

这是条件性无界缓冲路径，不应把所有控制台连接都归类为泄漏。正常关闭时的 Socket 清理和 Lease 释放已经存在。

#### 建议方向

- 为下行设置明确的字节高水位；
- 根据发送进度暂停和恢复上游读取；
- 对长期无法消费的客户端采取丢帧或断开策略；
- 为握手阶段的 `pendingUpstream` 增加独立上限；
- 保持关闭时的 Socket、Lease 和定时器清理。

#### 验证建议

通过代理或测试客户端限制读取速度，保持动态画面，持续观察 `bufferedAmount`、Node.js RSS、`external`、`arrayBuffers` 和连接状态。客户端恢复消费或断开后，相关内存应能够回落。

---

### PERF-003：归档后 SessionRecord 和事件环继续驻留

#### 问题描述

Guest Worker RPC 进程通过常驻 `sessions: Map` 保存 SessionRecord。每条记录包含事件数组和事件字节计数，单会话上限为 1000 条或 32 MiB。

归档路由只更新归档引用和状态，没有删除 SessionRecord 或清空事件。只有显式 DELETE 路由会删除 Map 项。

控制平面的正常归档和自动归档会取消宿主订阅并删除自己的 active 项，但不会继续调用 RPC 的 close/DELETE。Pi 子进程本身会关闭并从 Pi 引擎 Map 删除；继续驻留的是 RPC 层的 SessionRecord。

#### 触发条件

- 同一 Guest RPC 进程中反复创建并归档不同 Worker；
- 归档后不再恢复，也不显式删除会话；
- 会话事件内容越多，单个遗留记录占用越明显。

#### 影响

- 已归档会话的事件环继续占用 Guest 内存；
- 单会话虽然有 1000 条或 32 MiB 上限，但归档会话总数没有上限；
- 长时间、多 Worker 使用后，Guest 内存可能在归档后不回落。

#### 代码位置

- `packages/agent-runtime/src/worker-rpc-server.ts:25-39`
- `packages/agent-runtime/src/worker-rpc-server.ts:83-85`
- `packages/agent-runtime/src/worker-rpc-server.ts:200-204`
- `packages/agent-runtime/src/worker-rpc-server.ts:257-305`
- `packages/agent-runtime/src/pi-engine.ts:425-466`
- `services/control-plane/src/workers/worker-runtime.service.ts:650-695`
- `services/control-plane/src/workers/worker-runtime.service.ts:1532-1548`

#### 边界条件

使用相同 `sessionId` 原生恢复时，`register()` 会替换旧记录。因此不能表述为“每个归档会话在任何情况下都会永久泄漏”。重点是不同会话持续归档且不再恢复的场景。

#### 判断

这是本次审查中最符合“长期运行后内存逐渐不回落”的代码路径。它属于 RPC 元数据及事件内容滞留，不是 Pi 子进程残留。

#### 建议方向

- 明确归档后是否仍需要提供事件重放；
- 若不需要，归档完成后删除 RPC SessionRecord；
- 若恢复流程只需要归档引用，保留最小元数据，立即清空事件环和流集合；
- 确保归档、删除、恢复替换和异常路径具有一致的生命周期语义。

#### 验证建议

连续创建并归档不同 Worker，不执行恢复。每轮归档后记录 `sessions.size`、各记录 `eventBytes` 和 Guest 堆快照；在 GC 后比较存活对象，确认 archived SessionRecord 是否仍由 Map 强引用。

## 5. 中优先级问题

### PERF-004：概览页事件刷新放大为宿主探测和目录扫描

#### 问题描述

概览页订阅任务、VM、Worker、项目和资源事件。每次失效都会执行 `reload()`，其中固定请求宿主检测、存储报告和设置，概览页还会请求任务看板和 VM 列表。

前端已有共享 WebSocket 和 250 ms 防抖，但持续事件仍可每 250 ms 触发一次刷新；`reload()` 没有在途请求保护，慢调用可能重叠。

后端一次刷新可能包含：

- Windows 上依次尝试 PowerShell CIM、WMI 和 `systeminfo`，每个命令超时 15 秒；
- 对多个存储目录递归执行 `readdir`，并逐文件执行 `lstat`。

#### 触发条件

- 用户停留在概览页；
- 任务或 Worker 持续产生事件；
- Windows 宿主探测或目录扫描较慢；
- 数据目录包含大量文件。

#### 影响

- 重复创建 PowerShell 或其他探测进程；
- 重复磁盘遍历和元数据查询；
- 请求重叠导致额外 CPU、I/O、对象分配和界面状态更新。

#### 代码位置

- `apps/web/src/Dashboard.tsx:266-310`
- `apps/web/src/api.ts:299-367`
- `apps/web/src/api.ts:420-455`
- `services/control-plane/src/host/host-inspection.service.ts:46-53`
- `services/control-plane/src/host/host-inspection.service.ts:104-160`
- `services/control-plane/src/storage/storage.service.ts:813-849`
- `services/control-plane/src/storage/fs-utils.ts:74-104`

#### 判断

这是条件性重复工作和刷新放大，不是直接内存泄漏。已有的 250 ms 防抖是有效保护，但不能替代在途控制、缓存和按数据类型细分刷新。

#### 建议方向

- 将宿主虚拟化能力等低频变化信息与动态资源数据分开缓存；
- 概览页事件只刷新受影响的聚合数据；
- 为 `reload()` 增加在途合并、取消或过期结果丢弃机制；
- 避免在普通任务事件上重复执行完整宿主检测和全目录统计。

---

### PERF-005：Pi 归档和恢复读取完整会话文件

#### 问题描述

归档时会通过 `get_messages` 获取完整消息数组。复制会话文件后，又通过 `readFile()` 将整个归档读入内存计算大小和 SHA-256。恢复备份时也会整文件读取并校验。

#### 触发条件

- 会话持续时间较长；
- 会话文件或消息数组较大；
- 多个归档或恢复操作集中执行。

#### 影响

- 完整 Buffer、消息对象和相关字符串同时存在时形成内存峰值；
- 大文件读取、哈希和垃圾回收造成操作期间停顿；
- Guest 与控制平面所在宿主都可能感受到短时内存压力。

#### 代码位置

- `packages/agent-runtime/src/pi-engine.ts:425-466`
- `packages/agent-runtime/src/pi-engine.ts:480-504`

#### 判断

这是操作期间的瞬时内存峰值，不是持续泄漏。文件读取完成后内存可以回收，但长会话会放大峰值。

#### 建议方向

- 使用文件 `stat` 获取大小；
- 使用流式 SHA-256，避免为校验整文件调用 `readFile()`；
- 评估是否可以只读取摘要所需内容，避免为尾部摘要获取完整消息数组。

---

### PERF-006：Worker 调度重复查询 VM 和队列

#### 问题描述

Worker 默认每 750 ms 调度一次，每轮最多读取 500 个 Worker。对空闲且活跃的 Worker：

1. `reconcileActive()` 查询 VM 电源状态；
2. `claimAndRun()` 再次查询同一 VM；
3. 随后查询该 VM 是否存在排队任务。

#### 触发条件

- 存在多个持续在线、空闲的 Worker；
- 调度长期运行；
- 控制平面数据库调用已经因其他任务变慢。

#### 影响

- 空闲状态也产生固定数据库查询；
- BetterSqlite3 的同步执行方式会放大事件循环占用；
- 活跃 Worker 越多，每轮调用次数越多。

#### 代码位置

- `services/control-plane/src/workers/worker-runtime.service.ts:285-286`
- `services/control-plane/src/workers/worker-runtime.service.ts:311-314`
- `services/control-plane/src/workers/worker-runtime.service.ts:2154-2187`
- `services/control-plane/src/workers/worker-runtime.service.ts:2279-2283`
- `services/control-plane/src/workers/worker-runtime.service.ts:2334-2345`
- `services/control-plane/src/workers/worker-runtime.service.ts:2445-2453`

#### 判断

这是数据库和 CPU 查询放大，不直接随历史任务总量增长。相关 VM 主键和任务状态索引已经存在，不应误报为缺少索引。

#### 建议方向

- 在同一轮调度中复用 VM 状态快照；
- 按 VM 批量检查队列，避免每个 Worker 重复查询；
- 保持现有每轮 Worker 数量限制和防重入机制。

## 6. 低优先级问题与观察项

### PERF-007：若干按历史 ID 留存的小型 Map 未完全清理

#### 代码位置与机制

- `services/control-plane/src/workers/worker-runtime.service.ts:254,2220-2225`：`lastTouchAt` 按 workerId 写入，未发现归档时的对应删除。
- `services/control-plane/src/models/model-broker.service.ts:62,491-499`：`recentRequests` 只清理当前 token 的一分钟时间戳，不删除闲置 token key。
- `services/control-plane/src/auth/auth.service.ts:120,305-317,355-360`：请求命中已过期会话时会删除 Map 项，但批量过期清理没有同步清理 `lastSeenWrites`。

#### 判断与建议

这些条目通常较小，优先级明显低于前三项。可以在 Worker 归档、令牌撤销和会话批量过期时同步删除；若对象无法枚举，可增加统一过期扫描。无需将其描述为短期高风险泄漏。

### PERF-008：Electron 主进程同步写入每条日志

#### 问题描述

桌面日志每条都调用同步 `appendFileSync()`，轮转检查也使用同步文件系统调用。控制平面输出由 Electron 主进程逐行接收并写入日志。

#### 代码位置

- `apps/desktop/src/logger.ts:112-153`
- `apps/desktop/src/control-plane-supervisor.ts:421-455`

#### 影响与判断

日志文件已有轮转，因此主要风险不是日志内容在内存中累积，而是日志集中输出时同步 I/O 阻塞 Electron 主进程，引起窗口交互或 IPC 短暂停顿。

#### 建议方向

使用有界异步写入队列，并统一管理文件轮转和背压；不要在 Electron 主进程的高频日志路径上逐条执行同步文件系统调用。

### 观察项：CUA 截图缓存有界，但字节预算偏大

- `services/control-plane/src/computer-use/cua-execution.service.ts:37-38`：单截图允许 64 MiB，每任务截图总量限制 512 MiB。
- `services/control-plane/src/computer-use/cua-execution.service.ts:124-131,1271-1285`：内存截图缓存限制为 16 项。

这不是无界泄漏，但缓存内容为 Base64 字符串，极端情况下驻留上限仍然较高。后续可改为总字节预算，而不只限制条目数。

## 7. 已确认的保护，不作为缺陷重复记录

- Worker RPC 单会话事件环限制为 1000 条或 32 MiB，事件字符串、数组和深度也会截断；慢 SSE 消费者会被断开。
- 普通事件 WebSocket 有缓冲阈值、连续跳过断开、心跳和半开连接清理。
- Pi JSONL RPC 的未终止响应缓冲有 16 MiB 上限， pending 命令有超时和退出清理。
- Router 文本缓冲有长度限制，回合定时器、事件订阅和引擎在失败、切换模型及销毁时有清理路径。
- CUA `taskLocks` 会清理，截图有单张、单任务和历史保留限制。
- 前端消息、工具记录和任务轨迹已有数量限制或按需分页；共享事件连接及主要轮询有清理逻辑。
- Go VM 锁和镜像下载锁按引用计数删除；Guest Action 去重缓存有 4096 项和 10 分钟上限。
- 镜像下载与哈希使用固定大小缓冲区流式处理，不应与 Pi 的整文件读取混为一谈。

## 8. 建议验证方案

### 8.1 测试场景

| 场景 | 操作 | 重点观察 |
| --- | --- | --- |
| 空闲基线 | 不打开复杂页面，控制平面和桌面持续运行 | 是否存在与业务无关的持续增长 |
| 历史规模 | 构造不同数量的已结束任务和 Worker | 每 5 秒调和耗时、SQL 时间、事件循环延迟 |
| VNC 慢消费 | 动态画面下限制客户端读取或暂停消费 | `bufferedAmount`、RSS、`external`、`arrayBuffers` |
| 归档周转 | 连续创建并归档不同 Worker，不恢复 | Guest `sessions.size`、`eventBytes`、堆中 SessionRecord 数量 |
| 长会话归档 | 构造较大的 Pi 会话文件并归档、恢复 | 瞬时 RSS、堆外 Buffer、GC 和归档耗时 |
| 概览事件风暴 | 打开概览页并持续产生任务事件 | 重叠请求数、PowerShell 进程数、磁盘 I/O、刷新频率 |

### 8.2 进程与指标

分别观察以下进程，避免把不同组件的内存混为一谈：

- Electron 主进程；
- Web Renderer；
- Node.js 控制平面；
- Guest Worker RPC 和 Pi 子进程；
- Go VM Supervisor；
- QEMU 进程。

建议记录：

- `heapUsed`、`heapTotal`、`external`、`arrayBuffers` 和 RSS；
- GC 次数、GC 时间和事件循环 P95/P99 延迟；
- 活跃 Socket、子进程、定时器和在途请求数量；
- Worker RPC `sessions.size` 与每会话 `eventBytes`；
- VNC WebSocket `bufferedAmount`；
- 数据目录大小、SQLite 数据库与 WAL 大小。

仅观察 `heapUsed` 不足以判断问题。Buffer、WebSocket 发送队列和部分原生内存可能更多体现在 `external`、`arrayBuffers` 或 RSS 中。

### 8.3 判定原则

- 每次测量前设置预热阶段，区分初始化分配与持续泄漏；
- 在可重复的测试构建中，于 GC 后比较堆快照和存活对象；
- 同时记录负载量，区分“缓存随工作量增长”和“工作结束后仍不释放”；
- 对 VNC 和归档场景分别验证停止负载、关闭连接和进程重启后的内存变化；
- 不以一次短时压测替代长期运行验证。

## 9. 建议处置顺序

1. **PERF-003**：先确认归档后的会话生命周期，避免 Guest 内存跨会话持续驻留。
2. **PERF-002**：为 VNC 增加下行背压和缓冲上限，消除慢客户端导致的无界增长。
3. **PERF-001**：消除资源报告中的重复全量物化，降低随历史增长的周期停顿。
4. 再处理概览页刷新、Pi 整文件读取和 Worker 查询放大。
5. 小 Map、截图缓存字节预算和同步日志作为后续治理项。

本文先作为问题基线。当前处置状态见第 10 节；未经真实慢客户端、Heap Snapshot 或长时 soak 验证的部分，不因单元测试通过而视为已完成运行环境验收。

## 10. 修复状态（2026-12-06）

本轮已按上述基线完成代码修复，并通过目标 Vitest、`pnpm check`（格式、Lint、类型、工作区测试、Go 测试与构建）以及阶段 6、8、9、12 Smoke。

| 编号 | 状态 | 处置 |
| --- | --- | --- |
| PERF-001 | 已修复 | 任务/Worker 统计改为 SQLite 分组条件聚合，报告不再物化全部历史行；无动作调和复用初始报告；空闲休眠只聚合运行中 VM，同时保留终态任务与归档 Worker 的最后活跃时间语义，无运行中 VM 时不读取任务、Worker 和 Lease。 |
| PERF-002 | 已修复 | VNC 下行改为单队列串行发送；画面块发送前暂停上游 Socket，发送回调后恢复；8 MiB 下行高水位和 1 MiB 握手缓冲上限触发关闭；保留 Lease、view-only、超时与清理语义。 |
| PERF-003 | 已修复 | RPC 归档成功后先发正常 `session_ended`，再幂等释放 SessionRecord（退订、清事件环和流），并按记录身份删除 Map 项；客户端收到正常终态后停止订阅，不再因 200 ms 重连把 404 误报为 `session_failed`；控制平面归档成功后立即解除宿主订阅，不重复调用会再次关闭引擎的 DELETE。 |
| PERF-004 | 已修复 | 概览页普通 task/vm/worker/project 事件只刷新看板与 VM 聚合，resource 事件保留完整刷新；前端增加在途合并和一次尾随刷新；宿主探测与存储报告增加后端 single-flight（宿主按 dataRoot 隔离）。 |
| PERF-005 | 已修复 | Pi 归档与恢复校验改为安全文件描述符上的流式 SHA-256，不再整文件 `readFile()`；归档摘要改用 Pi 的 `get_last_assistant_text` 与 `get_state.messageCount`，不再传输完整消息数组。 |
| PERF-006 | 已修复 | Worker 调度每 tick 按去重 VM 批量读取电源状态和 queued 队列门；快照仅作只读预检，保留 `claimIdle()` 原子条件、`claimNext()` 事务内权威复核、每轮 Worker 上限和直接 prompt 路径。 |
| PERF-007 | 已修复 | Worker 归档时删除 `lastTouchAt`；模型 Broker 在周期 retention 和令牌撤销时清理 `recentRequests`；认证批量过期同步删除 `lastSeenWrites`。 |
| PERF-008 | 已修复 | 桌面日志改为共享单 writer 的有界异步队列（默认 4 MiB，满时丢弃并记录摘要），轮转串行化；退出前等待 `flush()`；日志调用方接口保持同步 `void`。 |
| CUA 观察项 | 已加固 | 截图缓存保留 16 项上限，新增 64 MiB 总 Base64 字节预算；超大单项绕过缓存但仍正常返回，替换 key 正确扣账。 |

仍需在目标环境验证：

- VNC 慢客户端下的实际 `bufferedAmount`、RSS、`external`、`arrayBuffers` 与断线恢复；单元测试覆盖握手缓冲上限和发送顺序，但未模拟真实长期慢消费；
- 不同历史规模下每轮调和 SQL 耗时、事件循环 P95/P99 与 GC，确认取消 JS 物化后的实际收益；
- 归档周转后的 Guest 堆快照与 `sessions.size`，以及长会话归档/恢复的瞬时内存峰值；
- 桌面日志持续风暴下的丢日志行为与退出刷盘；
- Pi 摘要现在沿用 `get_last_assistant_text` 的选择语义（会 trim，最后一条 assistant 无文本时直接回退到消息数摘要，不再向前查找更早的 assistant），需要按产品预期确认该语义可接受。

## 11. 长期数据增长与空间回收（2026-12-29）

### 11.1 问题

多数历史表只写入不清理。外键 cascade 只在会话或 Worker 被删除时生效，而归档 Worker 和历史任务默认永久保留，所以 `conversation_messages`、`router_messages`、`router_tool_calls`、`worker_resume_contexts`、`worker_inputs`、`bot_outbound`、`bot_turns`、`processed_events`、`idempotency_keys` 实际是单调增长的。数据库没有启用 `auto_vacuum`，删除后的空闲页不会归还操作系统；WAL 也不做截断检查点，文件停留在历史高水位。两者都会拖慢迁移、备份和升级备份。

### 11.2 保留策略

所有窗口集中在 `services/control-plane/src/persistence/retention.ts`，每个窗口可用环境变量配置；非法的值会被忽略（等同于未设置）：非聊天窗口回退到默认值，聊天窗口回退到应用内设置值（没有保存过设置时为默认 365 天），写错环境变量不会覆盖已保存的聊天设置。

| 类别 | 表 | 默认 | 环境变量 |
| --- | --- | --- | --- |
| 任务与 Worker 历史 | `task_events`、`project_activities`、`cua_*`、`notifications`、`model_requests`、`worker_inputs`、`worker_resume_contexts` | 90 天 | `AGENT_IN_BOX_RETENTION_DAYS` |
| 用户可见聊天 | `conversation_messages`、`router_messages`、`router_tool_calls` | 365 天 | 应用内设置“设置 → 存储 → 数据保留”；`AGENT_IN_BOX_CONVERSATION_RETENTION_DAYS` 设置时覆盖它（0 表示永久保留） |
| 事件去重 | `processed_events` | 7 天 | `AGENT_IN_BOX_DEDUP_RETENTION_DAYS` |
| 任务幂等键 | `idempotency_keys` | 30 天 | `AGENT_IN_BOX_IDEMPOTENCY_RETENTION_DAYS` |
| 机器人终态记录 | `bot_events`、`bot_outbound`、`bot_turns` | 7 天 | `AGENT_IN_BOX_BOT_RETENTION_DAYS` |

窗口的语义：

- 去重窗口过期后，同一事件再次到达会被重新处理。
- 幂等窗口过期后，同一请求重试会新建任务。现有调用方的键都按单次请求生成（随机 UUID、工具调用 ID），不存在 30 天后的重试。
- 聊天窗口只按 `created_at` 判断，不区分会话是否活跃。
- 聊天保留时长是应用内设置，存放在 `app_settings` 的 `retention` 键，取值为 0～3650 的整数天数；设置接口 `GET`/`PATCH /api/v1/settings` 的 `retention.chatRetentionDays` 读写它。存储内容损坏时本轮跳过聊天清理，不会用默认值去猜；设置接口与诊断读取会降级为默认值并分别返回 `retentionCorrupted: true` / `corrupted: true` 警告，保存一次有效的 `PATCH /api/v1/settings` 即可覆盖修复。

永不清理的内容：活跃任务的历史、待审批或待人工验证的证据、`pending` 的 `worker_inputs`、`pending`/`sending` 的 `bot_outbound`、`running` 的 `bot_turns`、关联到未结束任务、失败（`/retry` 仍可重试）或仍待审批任务的 `bot_turns`（删除回合会级联删除 `bot_task_links`，失败任务的链接保留到任务完成或取消后再按窗口清理）、未投递的 outbox、未读通知。

`DataRetentionService` 在控制平面开始监听后由启动入口调用 `startBackground()`，60 秒后首次运行，之后每 6 小时一轮。每张表按 500 行一批删除，单表预算 2 秒，预算用完则留给下一轮；`worker_resume_contexts` 先删截图文件再删记录，文件删除失败时保留记录下次重试。聊天三张表及保留清理用到的索引由后台维护 `ensureRetentionIndexes` 幂等创建（不再作为启动迁移 021 同步创建），清理按索引取最旧的一批，不再全表扫描；其中 `bot_task_links(turn_id, task_id)` 让 `pruneBotTurns` 的每个 `NOT EXISTS` 走覆盖索引查找，`bot_turns((coalesce(completed_at, updated_at)))`、`bot_outbound(state, created_at)`、`worker_inputs(created_at)` 等索引匹配各表清理谓词与排序列，`retention-indexes.test.ts` 用 `EXPLAIN QUERY PLAN` 固定这些执行计划。

### 11.3 空间回收

- 新建数据库在创建任何表之前设置 `auto_vacuum = INCREMENTAL`。必须在切换 WAL 之前设置，否则文件已算“存在”，需要 `VACUUM` 才能生效。
- 旧数据库的转换移到控制平面监听后的后台维护（`main.ts` 在 `listen` 成功后调用 `DataRetentionService.startBackground()`，首次运行在监听后 60 秒）：确认 `auto_vacuum=none` 后执行 `pragma auto_vacuum = INCREMENTAL`、`VACUUM`、`wal_checkpoint(TRUNCATE)`，不再占用启动健康检查窗口。旧库大小按主文件加 `-wal` 合计；超过默认 256 MiB（`AGENT_IN_BOX_AUTO_VACUUM_MAX_MB` 可配置，0 表示禁用）或可用空间不足（总大小的 1.2 倍加 128 MiB）时跳过并记录警告；`statfs` 失败或拿不到正数可用空间时同样跳过，不会绕过检查；转换失败只记录警告。
- 每轮保留清理之后先做增量 vacuum，再截断 WAL。增量 vacuum 每块 1024 页、预算 1 秒、单轮上限 262144 页，块之间让出事件循环；`wal_checkpoint(TRUNCATE)` 返回 busy 时只记录警告，下一轮重试。
- 增量 vacuum 必须通过原生连接 `exec` 执行：预编译语句单步只回收 1 页。它也不能在事务内执行，有打开的事务时本轮跳过。

### 11.4 诊断

`DiagnosticsReport.database` 新增 `space`（页大小、页数、空闲页、可回收字节、`auto_vacuum` 模式）和 `retention`（当前各窗口天数、`corrupted` 标记、上一轮运行时间与删除行数），`tableCounts` 覆盖全部增长表，并新增检查项“数据库空间回收”：未启用增量 vacuum、空闲页超过 64 MiB 且占文件 25% 以上（仅 `incremental` 模式提示“下一轮维护时回收”，`none` 模式不再自相矛盾）、或 WAL 超过 64 MiB 时为 warning；另新增“数据保留设置”检查，存储损坏时为 warning。

### 11.5 验证状态

- 已通过：`data-retention.service.test.ts`（各窗口、保留条件、聊天窗口为 0 时不清理、失败可重试任务保留机器人链接、删除后文件缩小且 WAL 截断）、`space.test.ts`（新库模式、旧库后台转换与数据完整性、含 WAL 的体积估算、大小上限与配置、空间未知/不足跳过、事务内拒绝）、`retention-indexes.test.ts`（后台索引幂等创建与清理执行计划）、`retention-settings.test.ts` / `onboarding.service.test.ts` / `diagnostics.service.test.ts`（损坏设置降级、PATCH 修复与诊断警告）、`useDashboardStorageSettings.test.ts`（保留天数空输入被拒绝）。
- 未验证：真实大库上的启动转换耗时与磁盘峰值、长时间运行后的数据库/WAL 大小曲线、用户可见聊天按时间清理后的界面表现。

