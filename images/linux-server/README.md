# Linux 服务器版（无桌面）Guest 镜像配方

本目录描述“服务器版”本地 VM 的镜像要求。开箱即用的服务器版 VM 使用官方 Ubuntu 24.04 cloud 基础镜像 + 内置 `linux-server-worker` cloud-init 首启初始化（不需要预建 golden 镜像）：内置镜像清单 `services/control-plane/src/images/default-manifest.ts` 已注册 `ubuntu-24.04-server-20261017-amd64`（`provisioning: "linux-server-worker"`），与桌面版条目使用同一固定版本、固定 SHA-256 的官方基础镜像、独立的下载文件名。离线或自定义场景仍可通过 `AGENT_IN_BOX_IMAGE_MANIFEST` 或预建镜像以同一 `provisioningProfile` 注册。宿主侧的 cloud-init 下发由 `services/control-plane/src/provisioning/provisioning.service.ts` 为 `linux-server-worker` 提供。

## 与桌面版的关系

| 项目                      | 桌面版（`linux-desktop-worker`）                  | 服务器版（`linux-server-worker`）              |
| ------------------------- | ------------------------------------------------- | ---------------------------------------------- |
| 图形环境                  | Xorg + 桌面会话 + VNC                             | 无（QEMU 不挂载显卡/指针设备）                 |
| Computer Use              | 可用（截图、输入）                                | **不可用**（控制面返回 `desktop_unavailable`） |
| Worker 能力               | `computer_use`（开发模式加 `filesystem`/`shell`） | `filesystem`、`shell`                          |
| Worker 模型要求           | 需要 `image` 多模态输入                           | 文本模型即可                                   |
| 镜像 provisioning profile | `linux-desktop-worker`                            | `linux-server-worker`                          |

服务器版 VM 没有任何桌面组件；控制面的 Computer Use 请求会被明确拒绝，不会回退到桌面版。

## 镜像要求

1. **无桌面**：不安装 `xfce4`、`lightdm`、`xorg`、`x11-xserver-utils`、`dbus-x11`、显卡/输入驱动或任何桌面会话自动登录配置；不启用显示管理器。
2. **最小包集**：systemd 正在运行；`openssh-server`、`curl`、`ca-certificates`、`cloud-init`（或等价首启初始化）即可。不要安装浏览器以外的 GUI 软件。
3. **专用用户**：`aib-worker`（非特权、无 sudo、不可登录 shell），工作目录 `/home/aib-worker/workspace`（`aib-worker:aib-worker`，`0750`），会话根目录 `/var/lib/agent-in-box/worker/sessions`（`0700`）。
4. **Worker Runtime 与 Guest Agent**：与桌面版共用 `images/linux/worker-runtime/install.sh`、unit 与资产契约（见 `images/linux/README.md`）。镜像构建阶段以 root 安装、只 `enable` 不 `start`；每 VM 的 RPC token、Guest Agent token、Model Broker token 由 Host 在 VM 创建/启动时按受控通道注入。**镜像内不得包含任何 token、Provider API Key 或 `models.json`。**
5. **可选 `browser` 能力**：如需让 Worker 使用浏览器类工具，可在构建阶段安装 Chromium（例如 `chromium` 包）并以无头方式运行；不安装则服务器版 Worker 仅提供 `filesystem`、`shell`。安装 Chromium 不改变 Computer Use 不可用这一结论。
6. **QEMU 侧**（由控制面/监督器保证，无需镜像配合）：服务器版 VM 以 `desktop: false` 创建，QEMU 不附加 `-vga`、`virtio-gpu`、`usb-tablet`/`virtio-tablet`，并使用 `-display none`；控制台输出走串口 `console.log`。

## cloud-init 下发

宿主侧 `ProvisioningService` 为两个 profile 提供 cloud-init：

- `availableFor("linux-server-worker")` 与 `availableFor("linux-desktop-worker")` 都返回 true：两种版本共用同一份 Guest Runtime 资产（`release/guest-runtime/linux-amd64`，由 `pnpm package:guest-runtime` 打包），差别只在 cloud-init 装什么。
- 请求 `user-data` 时，宿主按 `vm_instances.edition` 推导 profile（`server` → `linux-server-worker`，否则桌面版），与 `vms/vm.service.ts` 的 `provisioningProfileFor` 一致。
- 服务器版的 user-data **不安装** `xfce4`、`lightdm`、`x11-xserver-utils`、`dbus-x11`，只保留 `curl`、`ca-certificates`、`xz-utils`（`tar -xJ` 需要）；不创建 `aib` 自动登录用户，不写 LightDM 自动登录配置，不执行 `systemctl start lightdm`，也不等待 `/tmp/.X11-unix/X0`。Guest Agent 与 Worker Runtime 的安装、/opt/agent-in-box 资产校验、RPC/Agent 令牌下发、`ready`/`fail` 回调与桌面版完全一致；`--cua-extension` 仍会安装：服务器版 Worker 会话以 completion-only 模式（`completionOnly: true`）运行它，只注册 `vm_task_complete` 完成工具（不注册屏幕截图、桌面输入或桌面人工验证工具），宿主 Broker 也只对该版本 VM 放行 `/v1/complete` 并核验 file/process 证据、拒绝屏幕证据。
- 服务器镜像没有 X 服务器，`agent-in-box-guest-agent` 启动时无法连接显示驱动，会告警并置空桌面：进程仍正常提供健康检查，心跳上报 `desktopAvailable: false`（`status: degraded`，`desktopError` 说明原因）。

`cloud-init/server-worker.user-data.yaml.example` 给出与桌面版 `images/linux/cloud-init/worker-runtime.user-data.yaml.example` 同构的无桌面首启示例（镜像构建阶段已完成安装时的手工/自定义 provisioning 参考）：只安装/启动 Guest Agent 与 Worker，不安装桌面相关包，`__PLACEHOLDER__` 由 provisioning 流程替换。生产镜像优先在构建阶段完成安装，避免首启依赖外网。

## 如何注册为 `linux-server-worker`

默认镜像清单已内置 `ubuntu-24.04-server-20261017-amd64` 条目（`provisioning: "linux-server-worker"`），无需额外配置即可在创建 VM 时选择“服务器版（无桌面）”（或在「虚拟机」页选择一键准备服务器版），未下载时由创建流程自动下载并校验同一官方基础镜像。

如需替换为内网镜像源或预构建 golden 镜像，通过 `AGENT_IN_BOX_IMAGE_MANIFEST` 指定自定义清单，关键是该条目的 `provisioning` 字段必须为 `linux-server-worker`（注意：清单内 `id` 与 `fileName` 必须与已有条目不同且不可在原地修改已注册条目）：

```json
{
  "schemaVersion": 1,
  "allowedHosts": ["mirrors.example.internal"],
  "images": [
    {
      "id": "ubuntu-24.04-server-custom-20261017-amd64",
      "name": "Ubuntu 24.04 Server（内网镜像源，自动初始化）",
      "osFamily": "linux",
      "osVersion": "24.04",
      "architecture": "amd64",
      "version": "20261017",
      "url": "https://mirrors.example.internal/ubuntu-24.04-server-20261017-amd64.qcow2",
      "fileName": "ubuntu-24.04-server-custom-20261017-amd64.qcow2",
      "sizeBytes": 621284352,
      "sha256": "0000000000000000000000000000000000000000000000000000000000000000",
      "provisioning": "linux-server-worker"
    }
  ]
}
```

注意：

- `sha256` / `sizeBytes` / `url` 必须填写真实产物的值；上面的示例为占位值。
- `provisioning` 为 `linux-server-worker` 的镜像只用于“版本 = 服务器版（无桌面）”的 VM；宿主会为该 profile 下发无桌面 cloud-init（见上节）。
- 创建服务器版 VM 时，自动初始化只接受服务器版（或带专用 Seed / `provisioning: "none"` 的普通）镜像；若所选镜像 profile 是桌面版，接口会在调用 Supervisor 前明确拒绝（提示所选镜像不支持服务器版自动初始化），不会静默改用桌面配方。
- 服务器版镜像也不会被桌面版自动初始化接受；前端创建表单会按所选版本过滤镜像列表，并在镜像卡片上标注“桌面版 / 服务器版（无桌面）”。

## 构建后验证（在真实镜像上手动执行）

```bash
# 1) 无桌面组件
! command -v Xorg
! systemctl is-enabled lightdm 2>/dev/null
dpkg -l | grep -E 'xfce4|lightdm|xserver-xorg' && echo "不应安装桌面包"

# 2) Worker 与 Guest Agent 已安装且已 enable（未注入 token 前不会启动）
systemctl is-enabled agent-in-box-worker.service
systemctl is-enabled agent-in-box-guest-agent.service
id aib-worker

# 3) 启动并注入 token 后
systemctl status agent-in-box-worker.service
ss -ltn '( sport = :7612 )'
```

若需浏览器能力，再确认 Chromium 以无头方式可用且不被 Computer Use 依赖。

## 已知边界

- 本目录只提供配方与示例，不包含镜像构建脚本、镜像产物或任何预置凭据。
- Guest Runtime 资产仍是同一份（由 `scripts/package-guest-runtime.mjs` 以 `linux-desktop-worker` 名字打包），服务器版不单独打包；宿主对两个 profile 都提供 cloud-init，不在磁盘上区分两份资产。
- 服务器版按“无桌面”使用 `images/linux/guest-agent/agent-in-box-guest-agent.service` 这一份 unit（其中 `Wants=/After=lightdm.service` 在无 LightDM 的镜像里只是空依赖，不影响启动），配方未单独提供 server 版 unit。
- 没有 QEMU 可执行文件和真实 Linux 镜像时，仅能通过单元测试验证 cloud-init 文本、profile 判定与接口行为；实际镜像的 `apt` 安装、首启 provisioning 与 Worker/Guest Agent 启动需在真实镜像上验证。
