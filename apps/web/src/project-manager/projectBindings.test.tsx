// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { defaultIsolatedWorkspacePath } from "@agent-in-box/domain";
import type {
  ProjectBindingRequest,
  ProjectBindingView,
  ProjectDetail,
  VmInstanceRecord,
  VmInstanceView,
} from "@agent-in-box/protocol";
import type { ToastApi } from "../ui";
import { BindingRow } from "./BindingRow";
import { SettingsPanel } from "./SettingsPanel";
import { useProjectManagerBindings } from "./useProjectManagerBindings";

const apiMocks = vi.hoisted(() => ({
  vms: vi.fn(),
  bindProjectVm: vi.fn(),
  unbindProjectVm: vi.fn(),
  updateProjectVmBinding: vi.fn(),
  projectBackups: vi.fn(),
}));

vi.mock("../api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      vms: apiMocks.vms,
      bindProjectVm: apiMocks.bindProjectVm,
      unbindProjectVm: apiMocks.unbindProjectVm,
      updateProjectVmBinding: apiMocks.updateProjectVmBinding,
      projectBackups: apiMocks.projectBackups,
    },
  };
});

function vmRecord(
  id: string,
  name: string,
  overrides: Partial<VmInstanceRecord> = {},
): VmInstanceRecord {
  return {
    id,
    name,
    targetKind: "vm",
    imageId: "img-1",
    osFamily: "linux",
    cpuCount: 2,
    memoryBytes: 4 * 1024 ** 3,
    diskBytes: 40 * 1024 ** 3,
    storageRoot: "/var/lib/aib",
    powerState: "running",
    guestHealth: "healthy",
    createdAt: "2027-01-01T00:00:00.000Z",
    lastStartedAt: null,
    provisioning: { state: "ready", message: null, startedAt: null },
    ...overrides,
  };
}

const VM_A = vmRecord("vm-a", "虚拟机甲");
const SSH_B = vmRecord("ssh-b", "远程机乙", { targetKind: "ssh", imageId: null });
const VM_BOUND = vmRecord("vm-bound", "已绑定虚拟机");

function bindingView(vm: VmInstanceRecord, guestWorkspacePath: string): ProjectBindingView {
  return {
    binding: {
      id: `bind-${vm.id}`,
      projectId: "proj-1",
      vmId: vm.id,
      guestWorkspacePath,
      isPrimary: false,
      createdAt: "2027-01-01T00:00:00.000Z",
    },
    vm,
    sharedProjects: [],
    sharedActiveTaskCount: 0,
    activeWorkers: [],
    queueDepth: 0,
  };
}

function projectDetail(bindings: ProjectBindingView[]): ProjectDetail {
  return {
    project: {
      id: "proj-1",
      name: "Alpha",
      description: "",
      defaultVmBindingId: null,
      workspaceConfig: {},
      agentConfig: { mcpEnabled: false },
      createdAt: "2027-01-01T00:00:00.000Z",
      updatedAt: "2027-01-01T00:00:00.000Z",
      archivedAt: null,
    },
    bindings,
    conversationCount: 0,
    activeTaskCount: 0,
    activeWorkerCount: 0,
    conversations: [],
    activities: [],
    artifacts: [],
  };
}

function makeToast(): ToastApi {
  return {
    show: vi.fn(() => "toast-1"),
    success: vi.fn(() => "toast-1"),
    error: vi.fn(() => "toast-1"),
    info: vi.fn(() => "toast-1"),
    dismiss: vi.fn(),
  };
}

function vmView(vm: VmInstanceRecord, defaultWorkspacePath?: string): VmInstanceView {
  return {
    vm,
    runtime: null,
    ...(defaultWorkspacePath !== undefined ? { ssh: { defaultWorkspacePath } } : {}),
  } as unknown as VmInstanceView;
}

function expectedVmDefault(vm: VmInstanceRecord): string {
  return defaultIsolatedWorkspacePath({
    projectId: "proj-1",
    projectName: "Alpha",
    osFamily: vm.osFamily,
    targetKind: vm.targetKind ?? "vm",
    targetDefaultWorkspacePath: null,
    legacyDefaultGuestWorkspacePath: null,
  });
}

function expectedSshDefault(vm: VmInstanceRecord, root: string): string {
  return defaultIsolatedWorkspacePath({
    projectId: "proj-1",
    projectName: "Alpha",
    osFamily: vm.osFamily,
    targetKind: "ssh",
    targetDefaultWorkspacePath: root,
    legacyDefaultGuestWorkspacePath: null,
  });
}

function HookHarness({
  detail,
  vms,
  toast,
}: {
  detail: ProjectDetail;
  vms: VmInstanceRecord[];
  toast: ToastApi;
}): React.JSX.Element {
  async function run<T>(action: () => Promise<T>): Promise<T | null> {
    try {
      return await action();
    } catch {
      return null;
    }
  }
  const b = useProjectManagerBindings({ detail, vms, run, toast });
  return (
    <form onSubmit={(event) => void b.addBinding(event)}>
      <output data-testid="selected-vm">{b.selectedBindVm}</output>
      <output data-testid="bind-path">{b.bindPath}</output>
      <output data-testid="default-path">{b.bindDefaultPath}</output>
      <output data-testid="available-vms">{b.availableVms.map((vm) => vm.id).join(",")}</output>
      <input
        aria-label="测试自定义路径"
        value={b.bindPath}
        onChange={(event) => b.setBindPath(event.target.value)}
      />
      <button type="button" onClick={() => b.selectBindingVm("vm-a")}>
        切到 vm-a
      </button>
      <button type="button" onClick={() => b.selectBindingVm("ssh-b")}>
        切到 ssh-b
      </button>
      <button type="submit">提交绑定</button>
    </form>
  );
}

function SettingsWithHook({
  detail,
  vms,
  toast,
}: {
  detail: ProjectDetail;
  vms: VmInstanceRecord[];
  toast: ToastApi;
}): React.JSX.Element {
  async function run<T>(action: () => Promise<T>): Promise<T | null> {
    try {
      return await action();
    } catch {
      return null;
    }
  }
  const b = useProjectManagerBindings({ detail, vms, run, toast });
  return (
    <SettingsPanel
      detail={detail}
      archived={false}
      busy={false}
      vms={vms}
      revision={0}
      onChanged={async () => undefined}
      setErrorMessage={() => undefined}
      run={run}
      availableVms={b.availableVms}
      selectedBindVm={b.selectedBindVm}
      bindPath={b.bindPath}
      setBindPath={b.setBindPath}
      bindDefaultPath={b.bindDefaultPath}
      bindPrimary={b.bindPrimary}
      setBindPrimary={b.setBindPrimary}
      selectBindingVm={b.selectBindingVm}
      addBinding={b.addBinding}
      requestUnbind={() => undefined}
      policyView={null}
      policyLoading
      policyMaxSteps="80"
      setPolicyMaxSteps={() => undefined}
      policyMinutes="15"
      setPolicyMinutes={() => undefined}
      policyHosts=""
      setPolicyHosts={() => undefined}
      policyRoots=""
      setPolicyRoots={() => undefined}
      policyApproval={[]}
      toggleApproval={() => undefined}
      savePolicy={async (event) => {
        event.preventDefault();
      }}
      restoreProject={async () => undefined}
      requestProjectConfirm={() => undefined}
    />
  );
}

beforeAll(() => {
  Element.prototype.scrollIntoView = vi.fn();
});

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => {
      throw new Error("测试中禁止发起真实网络请求");
    }),
  );
  vi.clearAllMocks();
  apiMocks.vms.mockResolvedValue({
    items: [vmView(VM_A), vmView(SSH_B, "/srv/ssh-base"), vmView(VM_BOUND)],
    supervisor: { available: true, message: null },
  });
  apiMocks.bindProjectVm.mockResolvedValue(projectDetail([]));
  apiMocks.projectBackups.mockResolvedValue([]);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe("useProjectManagerBindings 新增绑定与切换目标", () => {
  it("默认空路径代表自动按项目隔离：排除已绑定目标，提交不传 guestWorkspacePath，并展示默认预计目录", async () => {
    const detail = projectDetail([bindingView(VM_BOUND, "/home/aib-worker/workspace/projects/x")]);
    render(<HookHarness detail={detail} vms={[VM_A, SSH_B, VM_BOUND]} toast={makeToast()} />);

    await waitFor(() => expect(apiMocks.vms).toHaveBeenCalled());
    expect(screen.getByTestId("available-vms").textContent).toBe("vm-a,ssh-b");
    expect(screen.getByTestId("selected-vm").textContent).toBe("vm-a");
    expect(screen.getByTestId("bind-path").textContent).toBe("");
    expect(screen.getByTestId("default-path").textContent).toBe(expectedVmDefault(VM_A));

    fireEvent.submit(
      screen.getByRole("button", { name: "提交绑定" }).closest("form") as HTMLFormElement,
    );

    await waitFor(() => expect(apiMocks.bindProjectVm).toHaveBeenCalledTimes(1));
    const [projectId, body] = apiMocks.bindProjectVm.mock.calls[0] as [
      string,
      ProjectBindingRequest,
    ];
    expect(projectId).toBe("proj-1");
    expect(body).toEqual({ vmId: "vm-a", isPrimary: false });
    expect(body).not.toHaveProperty("guestWorkspacePath");
  });

  it("切换目标时重置自定义路径与预计目录，不把上一个目标的路径带到新目标", async () => {
    const detail = projectDetail([]);
    const toast = makeToast();
    render(<HookHarness detail={detail} vms={[VM_A, SSH_B]} toast={toast} />);

    await waitFor(() => expect(apiMocks.vms).toHaveBeenCalled());
    fireEvent.change(screen.getByLabelText("测试自定义路径"), {
      target: { value: " /custom/only-for-vm-a " },
    });
    expect(screen.getByTestId("bind-path").textContent).toBe(" /custom/only-for-vm-a ");

    fireEvent.click(screen.getByRole("button", { name: "切到 ssh-b" }));
    expect(screen.getByTestId("selected-vm").textContent).toBe("ssh-b");
    expect(screen.getByTestId("bind-path").textContent).toBe("");
    await waitFor(() =>
      expect(screen.getByTestId("default-path").textContent).toBe(
        expectedSshDefault(SSH_B, "/srv/ssh-base"),
      ),
    );

    fireEvent.submit(
      screen.getByRole("button", { name: "提交绑定" }).closest("form") as HTMLFormElement,
    );
    await waitFor(() => expect(apiMocks.bindProjectVm).toHaveBeenCalledTimes(1));
    const body = apiMocks.bindProjectVm.mock.calls[0]?.[1] as ProjectBindingRequest;
    expect(body).toEqual({ vmId: "ssh-b", isPrimary: false });
    expect(body).not.toHaveProperty("guestWorkspacePath");

    // 切回新目标后输入的自定义路径仍会按显式路径提交。
    fireEvent.click(screen.getByRole("button", { name: "切到 vm-a" }));
    fireEvent.change(screen.getByLabelText("测试自定义路径"), {
      target: { value: "  /srv/vm-a/custom  " },
    });
    fireEvent.submit(
      screen.getByRole("button", { name: "提交绑定" }).closest("form") as HTMLFormElement,
    );
    await waitFor(() => expect(apiMocks.bindProjectVm).toHaveBeenCalledTimes(2));
    expect(apiMocks.bindProjectVm.mock.calls[1]?.[1]).toEqual({
      vmId: "vm-a",
      guestWorkspacePath: "/srv/vm-a/custom",
      isPrimary: false,
    });
  });

  it("SSH 目标填写非法自定义路径时前端拦截并提示 POSIX 规则，不调用绑定接口", async () => {
    const toast = makeToast();
    render(<HookHarness detail={projectDetail([])} vms={[VM_A, SSH_B]} toast={toast} />);
    await waitFor(() => expect(apiMocks.vms).toHaveBeenCalled());

    fireEvent.click(screen.getByRole("button", { name: "切到 ssh-b" }));
    fireEvent.change(screen.getByLabelText("测试自定义路径"), {
      target: { value: "/srv/../escape" },
    });
    fireEvent.submit(
      screen.getByRole("button", { name: "提交绑定" }).closest("form") as HTMLFormElement,
    );

    expect(apiMocks.bindProjectVm).not.toHaveBeenCalled();
    expect(toast.error).toHaveBeenCalledTimes(1);
    expect(toast.error).toHaveBeenCalledWith(expect.stringContaining("POSIX 绝对路径"));
  });
});

describe("SettingsPanel 新增绑定表单集成", () => {
  it(
    "展示自动隔离预计目录；通过下拉切换目标后自定义路径被重置，提交不带 guestWorkspacePath",
    { timeout: 15_000 },
    async () => {
      const detail = projectDetail([]);
      const allVms = [VM_A, SSH_B];
      const { container } = render(
        <SettingsWithHook detail={detail} vms={allVms} toast={makeToast()} />,
      );

      expect(await screen.findByText("添加执行目标")).toBeTruthy();
      const vmInput = (await screen.findByRole("textbox", {
        name: "虚拟机工作目录路径",
      })) as HTMLInputElement;
      expect(vmInput.value).toBe("");
      expect(screen.getByText(expectedVmDefault(VM_A))).toBeTruthy();

      fireEvent.change(vmInput, { target: { value: "/custom/must-not-leak" } });
      expect(vmInput.value).toBe("/custom/must-not-leak");

      const trigger = container.querySelector(
        ".binding-form-new .select-trigger",
      ) as HTMLButtonElement;
      expect(trigger).toBeTruthy();
      fireEvent.click(trigger);
      const options = await screen.findAllByRole("option");
      const sshOption = options.find((opt) => opt.textContent?.includes("远程机乙"));
      expect(sshOption).toBeTruthy();
      fireEvent.click(sshOption as HTMLElement);

      const sshInput = (await screen.findByRole("textbox", {
        name: "远端工作目录路径",
      })) as HTMLInputElement;
      expect(sshInput.value).toBe("");
      await waitFor(() =>
        expect(screen.getByText(expectedSshDefault(SSH_B, "/srv/ssh-base"))).toBeTruthy(),
      );

      fireEvent.click(screen.getByRole("button", { name: "绑定执行目标" }));
      await waitFor(() => expect(apiMocks.bindProjectVm).toHaveBeenCalledTimes(1));
      const [id, body] = apiMocks.bindProjectVm.mock.calls[0] as [string, ProjectBindingRequest];
      expect(id).toBe("proj-1");
      expect(body).toEqual({ vmId: "ssh-b", isPrimary: false });
      expect(body).not.toHaveProperty("guestWorkspacePath");
    },
  );
});

describe("BindingRow 已有绑定目录编辑", () => {
  it("初始展示已有绑定路径；「恢复自动」后保存提交空 guestWorkspacePath 以恢复按项目隔离", async () => {
    const item = bindingView(VM_BOUND, "/home/aib-worker/workspace/projects/old");
    const onChanged = vi.fn(async () => undefined);
    apiMocks.updateProjectVmBinding.mockResolvedValue(projectDetail([item]));

    render(
      <BindingRow
        item={item}
        currentProjectId="proj-1"
        archived={false}
        busy={false}
        onChanged={onChanged}
        onError={() => undefined}
        onRequestUnbind={() => undefined}
      />,
    );

    const input = screen.getByRole("textbox", { name: "虚拟机工作目录路径" }) as HTMLInputElement;
    expect(input.value).toBe("/home/aib-worker/workspace/projects/old");
    expect(screen.getByRole("button", { name: "保存目录" })).toHaveProperty("disabled", true);

    fireEvent.click(screen.getByRole("button", { name: "恢复自动" }));
    expect(input.value).toBe("");
    const saveButton = screen.getByRole("button", { name: "保存目录" });
    expect(saveButton).toHaveProperty("disabled", false);
    fireEvent.click(saveButton);

    await waitFor(() => expect(apiMocks.updateProjectVmBinding).toHaveBeenCalledTimes(1));
    expect(apiMocks.updateProjectVmBinding).toHaveBeenCalledWith("proj-1", item.binding.id, {
      guestWorkspacePath: "",
    });
    expect(onChanged).toHaveBeenCalledTimes(1);
  });

  it("SSH 绑定提示恢复自动可改回隔离目录，修改后保存提交去除首尾空白的 guestWorkspacePath", async () => {
    const item = bindingView(SSH_B, "/srv/ssh-base/projects/old");
    apiMocks.updateProjectVmBinding.mockResolvedValue(projectDetail([item]));

    render(
      <BindingRow
        item={item}
        currentProjectId="proj-1"
        archived={false}
        busy={false}
        onChanged={async () => undefined}
        onError={() => undefined}
        onRequestUnbind={() => undefined}
      />,
    );

    expect(screen.getByText(/点击「恢复自动」并保存可改回按项目隔离目录/)).toBeTruthy();
    fireEvent.change(screen.getByRole("textbox", { name: "远端工作目录路径" }), {
      target: { value: "  /srv/ssh-base/custom-new  " },
    });
    fireEvent.click(screen.getByRole("button", { name: "保存目录" }));

    await waitFor(() =>
      expect(apiMocks.updateProjectVmBinding).toHaveBeenCalledWith("proj-1", item.binding.id, {
        guestWorkspacePath: "/srv/ssh-base/custom-new",
      }),
    );
  });
});
