import { Buffer } from "node:buffer";
import { mkdtemp, rm, truncate, writeFile } from "node:fs/promises";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { createFeishuBotConnector, type AccessTokenProvider } from "./feishu";
import type { HttpClient, HttpRequest } from "./http";
import { QqProtocol, qqConversationId, type QqOutboundBotMessage } from "./qq";

const FEISHU_APP_ID = "cli_0123456789abcdef";
const MIB = 1024 * 1024;

async function withTempFile(
  fileName: string,
  contents: Buffer | number,
  run: (filePath: string) => Promise<void>,
): Promise<void> {
  const directory = await mkdtemp(path.join(process.cwd(), ".bot-attachment-test-"));
  try {
    const filePath = path.join(directory, fileName);
    if (typeof contents === "number") {
      await writeFile(filePath, Buffer.alloc(0));
      await truncate(filePath, contents);
    } else {
      await writeFile(filePath, contents);
    }
    await run(filePath);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

function jsonBody(request: HttpRequest): Record<string, unknown> {
  if (typeof request.body !== "string") {
    throw new Error("expected a JSON request body");
  }
  return JSON.parse(request.body) as Record<string, unknown>;
}

function binaryBody(request: HttpRequest): Buffer {
  if (!(request.body instanceof Uint8Array)) {
    throw new Error("expected a binary request body");
  }
  return Buffer.from(request.body);
}

function requestTarget(request: HttpRequest): string {
  const url = new URL(request.url);
  return url.pathname + url.search;
}

function fixedFeishuToken(token = "feishu-token"): AccessTokenProvider {
  return { getToken: async () => token };
}

describe("bot attachment sending", () => {
  it("sends Feishu text, binary multipart upload, then a file message with the returned key", async () => {
    const requests: HttpRequest[] = [];
    const httpClient: HttpClient = async (request) => {
      requests.push(request);
      if (new URL(request.url).pathname === "/open-apis/im/v1/files") {
        return {
          status: 200,
          body: JSON.stringify({ code: 0, data: { file_key: "file-key-from-upload" } }),
        };
      }
      return { status: 200, body: JSON.stringify({ code: 0 }) };
    };
    const connector = createFeishuBotConnector({
      appId: FEISHU_APP_ID,
      appSecret: "test-secret",
      deviceId: "device-1",
      domain: "https://feishu.invalid",
      httpClient,
      tokenProvider: fixedFeishuToken(),
    });
    const payload = Buffer.from([0x00, 0xff, 0x01, 0x80, 0x41, 0x00, 0xfe]);

    await withTempFile("report.bin", payload, async (filePath) => {
      await connector.send({
        platform: "feishu",
        conversationId: "oc_chat_1",
        text: "attached report",
        attachments: [filePath],
      });
    });

    expect(requests.map(requestTarget)).toEqual([
      "/open-apis/im/v1/messages?receive_id_type=chat_id",
      "/open-apis/im/v1/files",
      "/open-apis/im/v1/messages?receive_id_type=chat_id",
    ]);
    expect(jsonBody(requests[0]!)).toMatchObject({
      receive_id: "oc_chat_1",
      msg_type: "text",
    });
    expect(JSON.parse(String(jsonBody(requests[0]!).content))).toEqual({
      text: "attached report",
    });

    const upload = requests[1]!;
    expect(upload.headers?.Authorization).toBe("Bearer feishu-token");
    const contentType = upload.headers?.["Content-Type"] ?? "";
    const boundary = /^multipart\/form-data; boundary=(.+)$/.exec(contentType)?.[1];
    expect(boundary).toBeTruthy();
    const body = binaryBody(upload);
    const payloadOffset = body.indexOf(payload);
    expect(payloadOffset).toBeGreaterThan(0);
    expect(body.subarray(payloadOffset, payloadOffset + payload.length)).toEqual(payload);
    expect(
      body.subarray(payloadOffset + payload.length, payloadOffset + payload.length + 200),
    ).toEqual(Buffer.from(`\r\n--${boundary}--\r\n`));
    const multipartText = body.toString("utf8");
    expect(multipartText).toContain('name="file_type"\r\n\r\nstream\r\n');
    expect(multipartText).toContain('name="file_name"\r\n\r\nreport.bin\r\n');
    expect(multipartText).toContain('name="file"; filename="report.bin"');

    const fileMessage = jsonBody(requests[2]!);
    expect(fileMessage).toMatchObject({ receive_id: "oc_chat_1", msg_type: "file" });
    expect(JSON.parse(String(fileMessage.content))).toEqual({
      file_key: "file-key-from-upload",
    });
  });

  it("refreshes a rejected Feishu upload token and uses the fresh token for the file message", async () => {
    const requests: HttpRequest[] = [];
    let uploadAttempts = 0;
    const httpClient: HttpClient = async (request) => {
      requests.push(request);
      if (new URL(request.url).pathname === "/open-apis/im/v1/files") {
        uploadAttempts += 1;
        if (uploadAttempts === 1) {
          return { status: 200, body: JSON.stringify({ code: 99991663 }) };
        }
        return {
          status: 200,
          body: JSON.stringify({ code: 0, data: { file_key: "fresh-file-key" } }),
        };
      }
      return { status: 200, body: JSON.stringify({ code: 0 }) };
    };
    const tokens = ["text-token", "stale-upload-token", "fresh-upload-token"];
    let tokenIndex = 0;
    let invalidations = 0;
    const tokenProvider: AccessTokenProvider = {
      getToken: async () => tokens[Math.min(tokenIndex++, tokens.length - 1)]!,
      invalidate: () => {
        invalidations += 1;
      },
    };
    const connector = createFeishuBotConnector({
      appId: FEISHU_APP_ID,
      appSecret: "test-secret",
      deviceId: "device-1",
      domain: "https://feishu.invalid",
      httpClient,
      tokenProvider,
    });

    await withTempFile("retry.txt", Buffer.from("retry"), async (filePath) => {
      await connector.send({
        platform: "feishu",
        conversationId: "oc_chat_1",
        text: "retry",
        attachments: [filePath],
      });
    });

    expect(invalidations).toBe(1);
    expect(uploadAttempts).toBe(2);
    expect(requests.map(requestTarget)).toEqual([
      "/open-apis/im/v1/messages?receive_id_type=chat_id",
      "/open-apis/im/v1/files",
      "/open-apis/im/v1/files",
      "/open-apis/im/v1/messages?receive_id_type=chat_id",
    ]);
    expect(requests[1]!.headers?.Authorization).toBe("Bearer stale-upload-token");
    expect(requests[2]!.headers?.Authorization).toBe("Bearer fresh-upload-token");
    expect(requests[3]!.headers?.Authorization).toBe("Bearer fresh-upload-token");
  });

  it.each([
    { label: "empty", size: 0 },
    { label: "larger than 30 MiB", size: 30 * MIB + 1 },
  ])("rejects a $label Feishu attachment without uploading it", async ({ size }) => {
    const requests: HttpRequest[] = [];
    const httpClient: HttpClient = async (request) => {
      requests.push(request);
      return { status: 200, body: JSON.stringify({ code: 0 }) };
    };
    const connector = createFeishuBotConnector({
      appId: FEISHU_APP_ID,
      appSecret: "test-secret",
      deviceId: "device-1",
      domain: "https://feishu.invalid",
      httpClient,
      tokenProvider: fixedFeishuToken(),
    });

    await withTempFile("invalid.dat", size, async (filePath) => {
      await expect(
        connector.send({
          platform: "feishu",
          conversationId: "oc_chat_1",
          text: "invalid attachment",
          attachments: [filePath],
        }),
      ).rejects.toThrow("non-empty regular file of at most 30 MiB");
    });

    expect(requests.map(requestTarget)).toEqual([
      "/open-apis/im/v1/messages?receive_id_type=chat_id",
    ]);
  });

  it("uploads QQ file bytes as base64 before sending msg_type 7 media", async () => {
    const requests: HttpRequest[] = [];
    const httpClient: HttpClient = async (request) => {
      requests.push(request);
      if (new URL(request.url).pathname.endsWith("/files")) {
        return { status: 200, body: JSON.stringify({ file_info: "qq-media-handle" }) };
      }
      return { status: 200, body: JSON.stringify({ id: "message-id" }) };
    };
    const protocol = new QqProtocol({
      apiBase: "https://qq.invalid",
      httpClient,
      tokenProvider: { getToken: async () => "qq-token" },
      intents: 1 << 25,
      shard: [0, 1],
      rateLimitReconnectDelayMs: 60_000,
    });
    const payload = Buffer.from([0x00, 0xff, 0x10, 0x20, 0x41]);

    await withTempFile("photo.bin", payload, async (filePath) => {
      const message: QqOutboundBotMessage = {
        platform: "qq",
        conversationId: qqConversationId("group", "group-1"),
        text: "attached photo",
        attachments: [filePath],
        replyToMessageId: "incoming-message",
        msgSeq: 3,
      };
      await protocol.sendMessage(message);
    });

    expect(requests.map(requestTarget)).toEqual([
      "/v2/groups/group-1/messages",
      "/v2/groups/group-1/files",
      "/v2/groups/group-1/messages",
    ]);
    expect(jsonBody(requests[0]!)).toEqual({
      msg_type: 0,
      content: "attached photo",
      msg_id: "incoming-message",
      msg_seq: 3,
    });
    expect(requests[1]!.headers?.Authorization).toBe("QQBot qq-token");
    expect(jsonBody(requests[1]!)).toEqual({
      file_type: 4,
      file_name: "photo.bin",
      file_data: payload.toString("base64"),
      srv_send_msg: false,
    });
    expect(jsonBody(requests[2]!)).toEqual({
      msg_type: 7,
      media: { file_info: "qq-media-handle" },
      msg_id: "incoming-message",
      msg_seq: 4,
    });
  });

  it.each([
    { label: "empty", size: 0 },
    { label: "larger than 5 MiB", size: 5 * MIB + 1 },
  ])("rejects a $label QQ attachment without uploading it", async ({ size }) => {
    const requests: HttpRequest[] = [];
    const httpClient: HttpClient = async (request) => {
      requests.push(request);
      return { status: 200, body: JSON.stringify({ id: "message-id" }) };
    };
    const protocol = new QqProtocol({
      apiBase: "https://qq.invalid",
      httpClient,
      tokenProvider: { getToken: async () => "qq-token" },
      intents: 1 << 25,
      shard: [0, 1],
      rateLimitReconnectDelayMs: 60_000,
    });

    await withTempFile("invalid.dat", size, async (filePath) => {
      await expect(
        protocol.sendMessage({
          platform: "qq",
          conversationId: qqConversationId("c2c", "user-1"),
          text: "invalid attachment",
          attachments: [filePath],
        }),
      ).rejects.toThrow("non-empty regular file of at most 5 MiB");
    });

    expect(requests.map(requestTarget)).toEqual(["/v2/users/user-1/messages"]);
  });

  it("resumes a partially delivered Feishu message without resending earlier stages", async () => {
    const requests: HttpRequest[] = [];
    const httpClient: HttpClient = async (request) => {
      requests.push(request);
      if (new URL(request.url).pathname === "/open-apis/im/v1/files") {
        return {
          status: 200,
          body: JSON.stringify({ code: 0, data: { file_key: "second-file-key" } }),
        };
      }
      return { status: 200, body: JSON.stringify({ code: 0 }) };
    };
    const connector = createFeishuBotConnector({
      appId: FEISHU_APP_ID,
      appSecret: "test-secret",
      deviceId: "device-1",
      domain: "https://feishu.invalid",
      httpClient,
      tokenProvider: fixedFeishuToken(),
    });
    const progress: Array<{ textSent: boolean; attachmentsSent: number }> = [];
    await withTempFile("first.bin", Buffer.from("first"), async (firstPath) => {
      await withTempFile("second.bin", Buffer.from("second"), async (secondPath) => {
        await connector.send(
          {
            platform: "feishu",
            conversationId: "oc_chat_1",
            text: "already delivered text",
            attachments: [firstPath, secondPath],
          },
          {
            progress: { textSent: true, attachmentsSent: 1 },
            onProgress: (next) => {
              progress.push(next);
            },
          },
        );
        expect(requests.map(requestTarget)).toEqual([
          "/open-apis/im/v1/files",
          "/open-apis/im/v1/messages?receive_id_type=chat_id",
        ]);
        const multipartText = binaryBody(requests[0]!).toString("utf8");
        expect(multipartText).toContain('filename="second.bin"');
        expect(multipartText).not.toContain("first.bin");
        expect(jsonBody(requests[1]!)).toMatchObject({ receive_id: "oc_chat_1", msg_type: "file" });
        expect(JSON.parse(String(jsonBody(requests[1]!).content))).toEqual({
          file_key: "second-file-key",
        });
        expect(progress).toEqual([{ textSent: true, attachmentsSent: 2 }]);
      });
    });
  });

  it("gives Feishu file uploads a timeout long enough for 30 MiB attachments", async () => {
    const requests: HttpRequest[] = [];
    const httpClient: HttpClient = async (request) => {
      requests.push(request);
      if (new URL(request.url).pathname === "/open-apis/im/v1/files") {
        return { status: 200, body: JSON.stringify({ code: 0, data: { file_key: "file-key" } }) };
      }
      return { status: 200, body: JSON.stringify({ code: 0 }) };
    };
    const connector = createFeishuBotConnector({
      appId: FEISHU_APP_ID,
      appSecret: "test-secret",
      deviceId: "device-1",
      domain: "https://feishu.invalid",
      httpClient,
      tokenProvider: fixedFeishuToken(),
    });
    await withTempFile("report.bin", Buffer.from("payload"), async (filePath) => {
      await connector.send({
        platform: "feishu",
        conversationId: "oc_chat_1",
        text: "timeout check",
        attachments: [filePath],
      });
    });
    const upload = requests.find((request) => requestTarget(request) === "/open-apis/im/v1/files");
    expect(upload?.timeoutMs).toBe(120_000);
    const textMessage = requests.find(
      (request) => requestTarget(request) === "/open-apis/im/v1/messages?receive_id_type=chat_id",
    );
    expect(textMessage?.timeoutMs).toBeUndefined();
  });

  it("resumes a partially delivered QQ reply without resending the text", async () => {
    const requests: HttpRequest[] = [];
    const httpClient: HttpClient = async (request) => {
      requests.push(request);
      if (new URL(request.url).pathname.endsWith("/files")) {
        return { status: 200, body: JSON.stringify({ file_info: "qq-media-handle" }) };
      }
      return { status: 200, body: JSON.stringify({ id: "message-id" }) };
    };
    const protocol = new QqProtocol({
      apiBase: "https://qq.invalid",
      httpClient,
      tokenProvider: { getToken: async () => "qq-token" },
      intents: 1 << 25,
      shard: [0, 1],
      rateLimitReconnectDelayMs: 60_000,
    });
    const progress: Array<{ textSent: boolean; attachmentsSent: number }> = [];
    await withTempFile("photo.bin", Buffer.from("qq-bytes"), async (filePath) => {
      const message: QqOutboundBotMessage = {
        platform: "qq",
        conversationId: qqConversationId("group", "group-1"),
        text: "already delivered text",
        attachments: [filePath],
        replyToMessageId: "incoming-message",
        msgSeq: 3,
      };
      await protocol.sendMessage(message, undefined, {
        progress: { textSent: true, attachmentsSent: 0 },
        onProgress: (next) => {
          progress.push(next);
        },
      });
    });
    expect(requests.map(requestTarget)).toEqual([
      "/v2/groups/group-1/files",
      "/v2/groups/group-1/messages",
    ]);
    expect(jsonBody(requests[1]!)).toEqual({
      msg_type: 7,
      media: { file_info: "qq-media-handle" },
      msg_id: "incoming-message",
      msg_seq: 4,
    });
    expect(progress).toEqual([{ textSent: true, attachmentsSent: 1 }]);
  });

  it("treats a QQ duplicate passive reply as delivered and still sends the attachment", async () => {
    const requests: HttpRequest[] = [];
    let messageAttempts = 0;
    const httpClient: HttpClient = async (request) => {
      requests.push(request);
      const pathname = new URL(request.url).pathname;
      if (pathname.endsWith("/files")) {
        return { status: 200, body: JSON.stringify({ file_info: "qq-media-handle" }) };
      }
      messageAttempts += 1;
      if (messageAttempts === 1) {
        return {
          status: 400,
          body: JSON.stringify({ err_code: 40054005, message: "duplicate msg_seq" }),
        };
      }
      return { status: 200, body: JSON.stringify({ id: "message-id" }) };
    };
    const protocol = new QqProtocol({
      apiBase: "https://qq.invalid",
      httpClient,
      tokenProvider: { getToken: async () => "qq-token" },
      intents: 1 << 25,
      shard: [0, 1],
      rateLimitReconnectDelayMs: 60_000,
    });
    const progress: Array<{ textSent: boolean; attachmentsSent: number }> = [];
    await withTempFile("photo.bin", Buffer.from("qq-bytes"), async (filePath) => {
      const message: QqOutboundBotMessage = {
        platform: "qq",
        conversationId: qqConversationId("group", "group-1"),
        text: "retried passive reply",
        attachments: [filePath],
        replyToMessageId: "incoming-message",
        msgSeq: 3,
      };
      await protocol.sendMessage(message, undefined, {
        onProgress: (next) => {
          progress.push(next);
        },
      });
    });
    expect(requests.map(requestTarget)).toEqual([
      "/v2/groups/group-1/messages",
      "/v2/groups/group-1/files",
      "/v2/groups/group-1/messages",
    ]);
    expect(jsonBody(requests[2]!)).toMatchObject({
      msg_type: 7,
      msg_id: "incoming-message",
      msg_seq: 4,
    });
    expect(progress).toEqual([
      { textSent: true, attachmentsSent: 0 },
      { textSent: true, attachmentsSent: 1 },
    ]);
  });
});
