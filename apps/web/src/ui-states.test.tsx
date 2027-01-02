// @vitest-environment jsdom
import { cleanup, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it } from "vitest";
import { EmptyState } from "./ui";

afterEach(cleanup);

describe("EmptyState heading level", () => {
  it("defaults to a level-3 heading", () => {
    render(<EmptyState title="暂无项目" />);
    expect(screen.getByRole("heading", { level: 3 }).textContent).toBe("暂无项目");
  });

  it("renders the requested heading level", () => {
    render(<EmptyState headingLevel={2} title="暂无任务" description="创建一个任务开始" />);
    expect(screen.getByRole("heading", { level: 2 }).textContent).toBe("暂无任务");
    cleanup();
    render(<EmptyState headingLevel={4} title="暂无通知" />);
    expect(screen.getByRole("heading", { level: 4 }).textContent).toBe("暂无通知");
  });
});
