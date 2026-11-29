import { createHmac } from "node:crypto";
import { readFileSync } from "node:fs";
import { Controller, Get, Headers } from "@nestjs/common";
import type { HealthResponse } from "@agent-in-box/protocol";
import { Public } from "./auth/auth.guard";
import { buildHealthResponse } from "./health";

const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{16,200}$/;

@Public()
@Controller()
export class HealthController {
  private readonly startedAt = new Date();
  private readonly instanceId = process.env.AGENT_IN_BOX_INSTANCE_ID?.trim() || undefined;
  private readonly instanceKeyFile =
    process.env.AGENT_IN_BOX_INSTANCE_KEY_FILE?.trim() || undefined;
  private instanceKey: string | null = null;

  @Get("healthz")
  healthz(@Headers("x-agent-in-box-challenge") challenge?: string): HealthResponse {
    return this.response(challenge);
  }

  @Get("api/v1/health")
  health(@Headers("x-agent-in-box-challenge") challenge?: string): HealthResponse {
    return this.response(challenge);
  }

  private response(challenge?: string): HealthResponse {
    const nonce = process.env.AGENT_IN_BOX_INSTANCE_NONCE?.trim() || undefined;
    if (!this.instanceId || !challenge || !CHALLENGE_PATTERN.test(challenge)) {
      // Without a challenge the response carries no secret; a peer that needs
      // identity must retry with a fresh challenge.
      return buildHealthResponse(this.startedAt, new Date(), {
        ...(nonce ? { instanceNonce: nonce } : {}),
        ...(this.instanceId ? { instanceId: this.instanceId } : {}),
      });
    }
    const key = this.readKey();
    if (!key) {
      return buildHealthResponse(this.startedAt, new Date(), {
        ...(nonce ? { instanceNonce: nonce } : {}),
        ...(this.instanceId ? { instanceId: this.instanceId } : {}),
      });
    }
    const instanceProof = createHmac("sha256", key)
      .update(`control-plane\n${this.instanceId}\n${challenge}`)
      .digest("base64url");
    return buildHealthResponse(this.startedAt, new Date(), {
      instanceId: this.instanceId,
      instanceProof,
    });
  }

  private readKey(): string | null {
    if (this.instanceKey) return this.instanceKey;
    if (!this.instanceKeyFile) return null;
    try {
      const value = readFileSync(this.instanceKeyFile, "utf8").trim();
      if (!/^[A-Za-z0-9_-]{32,128}$/.test(value)) return null;
      this.instanceKey = value;
      return value;
    } catch {
      return null;
    }
  }
}
