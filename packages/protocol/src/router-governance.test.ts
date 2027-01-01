import { describe, expect, it } from "vitest";
import {
  ACCEPTANCE_CRITERION_STATUSES,
  ACCEPTANCE_METHODS,
  ROUTER_DECISION_CONFIDENCES,
  ROUTER_EVENT_KINDS,
  ROUTER_EVENT_STATUSES,
  ROUTER_PRINCIPLE_SCOPES,
  ROUTER_PRINCIPLE_SOURCES,
  ROUTER_PRINCIPLE_STATUSES,
  TASK_REVIEWERS,
  TASK_REVIEW_VERDICTS,
  isAcceptanceCriterionStatus,
  isAcceptanceMethod,
  isRouterDecisionConfidence,
  isRouterEventKind,
  isRouterEventStatus,
  isRouterPrincipleScope,
  isRouterPrincipleSource,
  isRouterPrincipleStatus,
  isTaskReviewer,
  isTaskReviewVerdict,
} from "./index";

const INVALID_VALUES = [null, undefined, 42, "", "unknown", "GENERAL"];

describe("router governance protocol guards", () => {
  it("accepts every principle scope and rejects invalid values", () => {
    for (const value of ROUTER_PRINCIPLE_SCOPES) {
      expect(isRouterPrincipleScope(value)).toBe(true);
    }
    expect(ROUTER_PRINCIPLE_SCOPES).toEqual([
      "general",
      "risk",
      "dispatch",
      "acceptance",
      "communication",
      "cost",
    ]);
    for (const value of [...INVALID_VALUES, "safety"]) {
      expect(isRouterPrincipleScope(value)).toBe(false);
    }
  });

  it("accepts every principle source and rejects invalid values", () => {
    for (const value of ROUTER_PRINCIPLE_SOURCES) {
      expect(isRouterPrincipleSource(value)).toBe(true);
    }
    for (const value of [...INVALID_VALUES, "system"]) {
      expect(isRouterPrincipleSource(value)).toBe(false);
    }
  });

  it("accepts every principle status and rejects invalid values", () => {
    for (const value of ROUTER_PRINCIPLE_STATUSES) {
      expect(isRouterPrincipleStatus(value)).toBe(true);
    }
    for (const value of [...INVALID_VALUES, "archived"]) {
      expect(isRouterPrincipleStatus(value)).toBe(false);
    }
  });

  it("accepts every decision confidence and rejects invalid values", () => {
    for (const value of ROUTER_DECISION_CONFIDENCES) {
      expect(isRouterDecisionConfidence(value)).toBe(true);
    }
    for (const value of [...INVALID_VALUES, "certain"]) {
      expect(isRouterDecisionConfidence(value)).toBe(false);
    }
  });

  it("accepts every acceptance method and rejects invalid values", () => {
    for (const value of ACCEPTANCE_METHODS) {
      expect(isAcceptanceMethod(value)).toBe(true);
    }
    for (const value of [...INVALID_VALUES, "api"]) {
      expect(isAcceptanceMethod(value)).toBe(false);
    }
  });

  it("accepts every acceptance criterion status and rejects invalid values", () => {
    for (const value of ACCEPTANCE_CRITERION_STATUSES) {
      expect(isAcceptanceCriterionStatus(value)).toBe(true);
    }
    for (const value of [...INVALID_VALUES, "skipped"]) {
      expect(isAcceptanceCriterionStatus(value)).toBe(false);
    }
  });

  it("accepts every task reviewer and rejects invalid values", () => {
    for (const value of TASK_REVIEWERS) {
      expect(isTaskReviewer(value)).toBe(true);
    }
    for (const value of [...INVALID_VALUES, "worker"]) {
      expect(isTaskReviewer(value)).toBe(false);
    }
  });

  it("accepts every task review verdict and rejects invalid values", () => {
    for (const value of TASK_REVIEW_VERDICTS) {
      expect(isTaskReviewVerdict(value)).toBe(true);
    }
    for (const value of [...INVALID_VALUES, "pending"]) {
      expect(isTaskReviewVerdict(value)).toBe(false);
    }
  });

  it("accepts every router event kind and rejects invalid values", () => {
    for (const value of ROUTER_EVENT_KINDS) {
      expect(isRouterEventKind(value)).toBe(true);
    }
    for (const value of [...INVALID_VALUES, "task_cancelled"]) {
      expect(isRouterEventKind(value)).toBe(false);
    }
  });

  it("accepts every router event status and rejects invalid values", () => {
    for (const value of ROUTER_EVENT_STATUSES) {
      expect(isRouterEventStatus(value)).toBe(true);
    }
    for (const value of [...INVALID_VALUES, "queued"]) {
      expect(isRouterEventStatus(value)).toBe(false);
    }
  });
});
