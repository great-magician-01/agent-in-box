import { describe, expect, it } from "vitest";
import type { TaskReplayView } from "@agent-in-box/protocol";
import { redactReplayView, scanReplayView } from "./replay.scanner";

const SECRETS = {
  apiKey: "sk-live-1234567890abcdef",
  accessKey: "aib_ABCDEFGHIJKLMNOPQRSTUVWXYZ012345",
  cookie: "aib_session=super-secret-cookie-value",
  bearer: "eyJhbGciOiJIUzI1NiJ9.payload.signature",
  password: "hunter2-secret",
  otp: "482913",
  email: "alice@example.com",
  phone: "13800138000",
  idCard: "11010519491231002X",
  privateKeyBody: "MIIEvQIBADANBgkqhkiG9w0BAQEFAASC",
  windowsPath: "C:\\Users\\alice\\secret.txt",
  posixPath: "/home/alice/.ssh/id_rsa",
  structuredToken: "structured-secret-value",
  urlPassword: "s3cret-url-pass",
};

const PRIVATE_KEY_BLOCK = `-----BEGIN PRIVATE KEY-----\n${SECRETS.privateKeyBody}\n-----END PRIVATE KEY-----`;

function makeView(): TaskReplayView {
  const now = "2026-12-29T10:00:00.000Z";
  return {
    schemaVersion: 1,
    readOnly: true,
    generatedAt: now,
    productVersion: "0.3.2",
    task: {
      id: "task-1",
      projectId: "project-1",
      vmId: "vm-1",
      originConversationId: "conv-1",
      originTurnId: null,
      assignedWorkerId: "worker-1",
      targetWorkerId: null,
      parentTaskId: null,
      objective: `登录并处理密码 api_key=${SECRETS.apiKey}，邮箱 ${SECRETS.email}`,
      status: "running",
      priority: 0,
      attemptCount: 1,
      createdAt: now,
      updatedAt: now,
      startedAt: now,
      completedAt: null,
      latestSummary: null,
      result: {
        token: SECRETS.structuredToken,
        status: `api_key=${SECRETS.apiKey}`,
        createdAt: SECRETS.email,
        type: `联系电话 ${SECRETS.phone}`,
        inputTokens: 42,
        outputTokens: 7,
        nested: {
          note: `Bearer ${SECRETS.bearer}`,
          private_key: SECRETS.privateKeyBody,
          phone: SECRETS.phone,
          idCard: SECRETS.idCard,
          path: SECRETS.windowsPath,
        },
      },
      errorCode: null,
      errorMessage: null,
    },
    execution: null,
    project: { id: "project-1", name: "Demo" },
    vm: { id: "vm-1", name: "VM" },
    worker: {
      id: "worker-1",
      status: "running",
      engineType: "pi-rpc",
      engineVersion: "1.5.1",
      providerId: "openai",
      modelId: "gpt-test",
    },
    model: {
      configured: { providerId: "openai", model: "gpt-test" },
      observed: [],
      telemetry: "none",
    },
    plugins: {
      workerPluginSnapshotId: null,
      snapshotId: null,
      snapshotCreatedAt: null,
      status: "none",
      scope: "worker_session_snapshot",
      extensions: [],
    },
    screenshots: [],
    actions: [
      {
        id: "action-1",
        taskId: "task-1",
        workerId: "worker-1",
        vmId: "vm-1",
        leaseId: "lease-1",
        type: "type_text",
        action: {
          type: "type_text",
          text: `password=${SECRETS.password}`,
          note: `---\n${PRIVATE_KEY_BLOCK}\n---`,
        },
        sourceScreenshotId: null,
        beforeScreenshotId: null,
        afterScreenshotId: null,
        display: { width: 1280, height: 720, dpi: 96, scaleFactor: 1 },
        executionAttempt: 1,
        status: "executed",
        result: { ok: true },
        errorCode: null,
        errorMessage: null,
        approvalId: "approval-1",
        createdAt: now,
        executedAt: now,
        durationMs: 10,
      },
    ],
    approvals: [
      {
        id: "approval-1",
        taskId: "task-1",
        workerId: "worker-1",
        actionId: "action-1",
        executionAttempt: 1,
        actionType: "type_text",
        contextSummary: `请求输入，验证码：${SECRETS.otp}`,
        status: "approved",
        requestedAt: now,
        expiresAt: now,
        resolvedAt: now,
        resolvedBy: "local-user",
        resolutionNote: `批准，Cookie ${SECRETS.cookie}，OTP ${SECRETS.otp}`,
        action: { type: "type_text", text: "password=[REDACTED]" },
      },
    ],
    messages: [
      {
        id: "msg-1",
        conversationId: "conv-1",
        workerId: "worker-1",
        taskId: "task-1",
        role: "user",
        mode: "prompt",
        content: `访问密钥 ${SECRETS.accessKey}，链接 https://user:${SECRETS.urlPassword}@example.com/a?token=abc123，路径 ${SECRETS.posixPath}，密钥 -----BEGIN PRIVATE KEY-----\n${SECRETS.privateKeyBody}\n-----END PRIVATE KEY-----`,
        createdAt: now,
      },
    ],
    artifacts: [],
    timeline: [],
    truncated: false,
  };
}

function collectStrings(value: unknown, out: string[] = []): string[] {
  if (typeof value === "string") out.push(value);
  else if (Array.isArray(value)) value.forEach((item) => collectStrings(item, out));
  else if (value !== null && typeof value === "object") {
    for (const entry of Object.values(value as Record<string, unknown>)) collectStrings(entry, out);
  }
  return out;
}

describe("replay sensitive scanner", () => {
  it("finds credentials, private keys, contact details and local paths without echoing secrets", () => {
    const view = makeView();
    const scan = scanReplayView(view, new Date("2026-12-29T11:00:00.000Z"));
    expect(scan.safe).toBe(false);
    expect(scan.scannerVersion).toBe("replay-sensitive-scan-v1");
    expect(scan.binaryContentScanned).toBe(false);
    expect(scan.summary.byCategory.private_key).toBeGreaterThanOrEqual(2);
    expect(scan.summary.byCategory.credential).toBeGreaterThanOrEqual(6);
    expect(scan.summary.byCategory.personal_contact).toBeGreaterThanOrEqual(3);
    expect(scan.summary.byCategory.local_path).toBeGreaterThanOrEqual(2);
    expect(scan.findings.some((item) => item.path === "task.result.token")).toBe(true);
    // Free-form result payloads are scanned even under key names that are structural at the view level.
    expect(scan.findings.some((item) => item.path === "task.result.status")).toBe(true);
    expect(scan.findings.some((item) => item.path === "task.result.createdAt")).toBe(true);
    expect(scan.findings.some((item) => item.path === "task.result.type")).toBe(true);
    expect(scan.findings.some((item) => item.path === "task.result.nested.phone")).toBe(true);
    expect(scan.findings.some((item) => item.entryId === "action:action-1")).toBe(true);
    expect(scan.findings.some((item) => item.entryId === "approval:approval-1")).toBe(true);
    expect(scan.findings.some((item) => item.entryId === "message:msg-1")).toBe(true);
    // Telemetry counters like inputTokens are not mistaken for secrets.
    expect(scan.findings.some((item) => item.path.includes("inputTokens"))).toBe(false);
    expect(scan.findings.some((item) => item.path.includes("outputTokens"))).toBe(false);
    // One Bearer message is reported once, not once per overlapping pattern.
    expect(scan.findings.filter((item) => item.path === "task.result.nested.note")).toHaveLength(1);

    const serialized = JSON.stringify(scan);
    for (const secret of [
      SECRETS.apiKey,
      SECRETS.accessKey,
      SECRETS.cookie,
      SECRETS.bearer,
      SECRETS.password,
      SECRETS.otp,
      SECRETS.email,
      SECRETS.phone,
      SECRETS.idCard,
      SECRETS.privateKeyBody,
      SECRETS.structuredToken,
      SECRETS.urlPassword,
    ]) {
      expect(serialized).not.toContain(secret);
    }
  });

  it("redacts a deep copy idempotently and leaves non-sensitive data intact", () => {
    const view = makeView();
    const originalObjective = view.task.objective;
    const redacted = redactReplayView(view);
    expect(redacted.replacements).toBeGreaterThan(0);
    // The input snapshot is untouched.
    expect(view.task.objective).toBe(originalObjective);
    expect(view.messages[0]?.content).toContain(SECRETS.accessKey);

    const strings = collectStrings(redacted.value);
    const joined = strings.join("\n");
    for (const secret of [
      SECRETS.apiKey,
      SECRETS.accessKey,
      SECRETS.cookie,
      SECRETS.bearer,
      SECRETS.password,
      SECRETS.otp,
      SECRETS.email,
      SECRETS.phone,
      SECRETS.idCard,
      SECRETS.privateKeyBody,
      SECRETS.structuredToken,
      SECRETS.urlPassword,
      SECRETS.windowsPath,
      SECRETS.posixPath,
    ]) {
      expect(joined).not.toContain(secret);
    }
    const result = redacted.value.task.result as Record<string, unknown>;
    expect(result.token).toBe("[REDACTED]");
    expect(result.inputTokens).toBe(42);
    expect(result.outputTokens).toBe(7);
    expect(redacted.value.messages[0]?.content).toContain("[REDACTED_ACCESS_KEY]");
    expect(redacted.value.messages[0]?.content).toContain("[REDACTED_PRIVATE_KEY]");

    const rescan = scanReplayView(redacted.value, new Date("2026-12-29T11:00:00.000Z"));
    expect(rescan.summary.total).toBe(0);
    expect(rescan.safe).toBe(true);
    const secondPass = redactReplayView(redacted.value);
    expect(secondPass.replacements).toBe(0);
  });
});
