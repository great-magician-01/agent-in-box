import { describe, expect, it } from "vitest";
import {
  AGENT_COST_TIERS,
  AGENT_CREDENTIAL_MODES,
  AGENT_ENGINE_TYPES,
  AGENT_MODEL_SOURCES,
  AGENT_PROFILE_DEFAULT_ID,
  AGENT_TOOL_POLICIES,
  isAgentCostTier,
  isAgentCredentialMode,
  isAgentEngineType,
  isAgentModelSource,
  isAgentToolPolicy,
} from "./index";

const INVALID_VALUES = [null, undefined, 42, "", "unknown", "PI-RPC"];

describe("agent profile protocol guards", () => {
  it("pins the built-in profile id", () => {
    expect(AGENT_PROFILE_DEFAULT_ID).toBe("pi-default");
  });

  it("accepts every engine type and rejects invalid values", () => {
    for (const value of AGENT_ENGINE_TYPES) {
      expect(isAgentEngineType(value)).toBe(true);
    }
    expect(AGENT_ENGINE_TYPES).toEqual(["pi-rpc", "claude-code", "codex", "dsh"]);
    for (const value of [...INVALID_VALUES, "pi"]) {
      expect(isAgentEngineType(value)).toBe(false);
    }
  });

  it("accepts every model source and rejects invalid values", () => {
    for (const value of AGENT_MODEL_SOURCES) {
      expect(isAgentModelSource(value)).toBe(true);
    }
    for (const value of [...INVALID_VALUES, "router"]) {
      expect(isAgentModelSource(value)).toBe(false);
    }
  });

  it("accepts every credential mode and rejects invalid values", () => {
    for (const value of AGENT_CREDENTIAL_MODES) {
      expect(isAgentCredentialMode(value)).toBe(true);
    }
    for (const value of [...INVALID_VALUES, "oauth"]) {
      expect(isAgentCredentialMode(value)).toBe(false);
    }
  });

  it("accepts every tool policy and rejects invalid values", () => {
    for (const value of AGENT_TOOL_POLICIES) {
      expect(isAgentToolPolicy(value)).toBe(true);
    }
    for (const value of [...INVALID_VALUES, "restricted"]) {
      expect(isAgentToolPolicy(value)).toBe(false);
    }
  });

  it("accepts every cost tier and rejects invalid values", () => {
    for (const value of AGENT_COST_TIERS) {
      expect(isAgentCostTier(value)).toBe(true);
    }
    for (const value of [...INVALID_VALUES, "free"]) {
      expect(isAgentCostTier(value)).toBe(false);
    }
  });
});
