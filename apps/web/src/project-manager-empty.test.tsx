// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ProjectView } from "@agent-in-box/protocol";

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    api: {
      ...actual.api,
      vms: vi.fn(async () => ({ items: [], supervisor: { available: true, message: null } })),
    },
  };
});

import { ProjectManager } from "./ProjectManager";
import { ProjectList } from "./project-manager/ProjectList";

const managerProps: ComponentProps<typeof ProjectManager> = {
  projects: [],
  vms: [],
  tasks: [],
  detail: null,
  selectedProjectId: null,
  selectedTab: "overview",
  loading: false,
  updating: false,
  error: null,
  revision: 0,
  onSelect: vi.fn(),
  onSelectTab: vi.fn(),
  onChanged: vi.fn(async () => undefined),
  onRetry: vi.fn(),
  onOpenTask: vi.fn(),
  onWorkerFocusApplied: vi.fn(),
};

function projectView(id: string, name: string): ProjectView {
  return {
    project: {
      id,
      name,
      description: "",
      archivedAt: null,
      createdAt: "2027-01-01T00:00:00.000Z",
      updatedAt: "2027-01-01T00:00:00.000Z",
    },
    bindings: [],
    conversationCount: 0,
    activeTaskCount: 0,
  } as unknown as ProjectView;
}

beforeEach(() => {
  vi.clearAllMocks();
});

afterEach(() => {
  cleanup();
});

describe("project empty states", () => {
  it("gives the empty project list a primary 新建项目 action instead of pointing to the header", () => {
    const onCreate = vi.fn();
    render(
      <ProjectList
        projects={[]}
        tasks={[]}
        loading={false}
        selectedProjectId={null}
        selectProjectItem={vi.fn()}
        onCreate={onCreate}
      />,
    );
    expect(screen.getByText("还没有项目")).toBeTruthy();
    expect(screen.queryByText(/右上角/)).toBeNull();
    const button = screen.getByRole("button", { name: "新建项目" });
    expect(button.className).toContain("primary");
    fireEvent.click(button);
    expect(onCreate).toHaveBeenCalledTimes(1);
  });

  it("keeps one 新建项目 action while the list is empty and opens the create dialog from it", async () => {
    render(<ProjectManager {...managerProps} />);

    expect(await screen.findByText("还没有项目")).toBeTruthy();
    expect(screen.queryByText("选择一个项目")).toBeNull();

    const buttons = screen.getAllByRole("button", { name: "新建项目" });
    expect(buttons.length).toBe(1);
    fireEvent.click(buttons[0]!);
    expect(await screen.findByRole("dialog", { name: "新建项目" })).toBeTruthy();
  });

  it("still shows 选择一个项目 when projects exist but none is selected", () => {
    render(<ProjectManager {...managerProps} projects={[projectView("p1", "示例项目")]} />);
    expect(screen.getByText("选择一个项目")).toBeTruthy();
    expect(screen.queryByText("还没有项目")).toBeNull();
    expect(screen.getByRole("button", { name: "新建项目" })).toBeTruthy();
  });
});
