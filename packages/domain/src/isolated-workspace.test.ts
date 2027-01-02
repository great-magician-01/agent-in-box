import { expect, it } from "vitest";
import { defaultIsolatedWorkspacePath } from "./index";

it.each([
  { osFamily: "linux", targetKind: "vm" },
  { osFamily: "windows", targetKind: "vm" },
  { osFamily: "linux", targetKind: "ssh", targetDefaultWorkspacePath: "/srv/data" },
])("isolates same-name projects with matching UUID prefixes on $targetKind $osFamily", (target) => {
  const project = {
    ...target,
    projectName: "测试项目",
    projectId: "aaaa0000-0000-4000-8000-000000000001",
  };
  const path = defaultIsolatedWorkspacePath(project);
  expect(
    defaultIsolatedWorkspacePath({ ...project, projectId: "aaaa0000-0000-4000-8000-000000000002" }),
  ).not.toBe(path);
  expect(path).toContain(project.projectId);
  if (target.targetKind === "ssh") expect(path.startsWith("/srv/data/projects/")).toBe(true);
});
