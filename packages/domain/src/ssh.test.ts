import { describe, expect, it } from "vitest";
import { classifyShellCommand, isSafePosixRootPath, normalizeSshHost } from "./ssh";

describe("classifyShellCommand", () => {
  it("allows simple provably read-only commands", () => {
    for (const command of [
      "ls -la",
      "pwd",
      "/bin/cat package.json",
      "grep -n 'foo;bar' src/index.ts",
      'echo "a;b > c"',
      "git status --short",
      "git -C /tmp/app log --oneline -5",
      "git branch --list",
      "find src -name '*.ts'",
      "systemctl status sshd --no-pager",
      "journalctl -u nginx -n 50 --no-pager",
      "sha256sum dist/app.js",
      "ls -la # trailing comment",
    ]) {
      expect(classifyShellCommand(command), command).toBe("read_only");
    }
  });

  it("classifies chaining, pipes, redirections and substitutions as mutating", () => {
    for (const command of [
      "ls; rm -rf /",
      "cat a | tee b",
      "echo ok > out.txt",
      "true && whoami",
      "echo $(whoami)",
      'echo "$(whoami)"',
      "echo `id`",
      "ls\nrm x",
      "cat /etc/passwd > /tmp/p",
      "echo hello\\;world",
    ]) {
      // echo hello\;world is a single escaped literal arg (safe) -> adjust assertion below
      if (command !== "echo hello\\;world") {
        expect(classifyShellCommand(command), command).toBe("mutating");
      }
    }
    expect(classifyShellCommand("echo hello\\;world")).toBe("read_only");
  });

  it("rejects disguised execution or mutating subcommands", () => {
    for (const command of [
      "./ls",
      "./node_modules/.bin/tool",
      "FOO=1 ls",
      "env FOO=1 rm x",
      "find /tmp -name x -delete",
      "find / -exec cat {} +",
      "git -c alias.pwn='!id' pwn",
      "git checkout main",
      "git branch -D feature",
      "git tag v1.0",
      "git branch new-feature",
      "systemctl restart sshd",
      "date -s tomorrow",
      "python3 -c 'print(1)'",
      "bash -c 'id'",
      "",
    ]) {
      expect(classifyShellCommand(command), command).toBe("mutating");
    }
  });
});

describe("SSH endpoint helpers", () => {
  it("normalizes safe hostnames and rejects URLs or userinfo", () => {
    expect(normalizeSshHost(" Example.COM ")).toBe("example.com");
    expect(normalizeSshHost("[::1]")).toBe("::1");
    expect(() => normalizeSshHost("user@example.com")).toThrow();
    expect(() => normalizeSshHost("ssh://example.com")).toThrow();
    expect(() => normalizeSshHost("example.com:2222")).toThrow();
  });

  it("validates remote runtime root paths", () => {
    expect(isSafePosixRootPath("/home/dev/.agent-in-box")).toBe(true);
    expect(isSafePosixRootPath("/")).toBe(false);
    expect(isSafePosixRootPath("/tmp/../etc")).toBe(false);
    expect(isSafePosixRootPath("//server/share")).toBe(false);
  });
});
