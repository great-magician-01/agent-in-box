import { Injectable } from "@nestjs/common";
import type { ModelSelection } from "@agent-in-box/protocol";

/**
 * Bridge from model configuration endpoints to the live host Router runtime.
 * ModelsModule cannot import RouterModule (RouterModule already imports
 * ModelsModule), so the Router registers this narrow surface at runtime.
 */
export interface ModelRouterRuntimeBridge {
  /** Rejects before any settings write when the Router cannot switch now. */
  assertCanApplyModelSelection(selection: ModelSelection): Promise<void>;
  /**
   * Applies an already-persisted Router selection to the session state:
   * restarts/disposes only when the running or persisted model actually differs.
   */
  applyModelSelection(selection: ModelSelection): Promise<void>;
}

@Injectable()
export class ModelRouterRuntimeRegistry {
  private bridge: ModelRouterRuntimeBridge | null = null;

  register(bridge: ModelRouterRuntimeBridge): () => void {
    this.bridge = bridge;
    return () => {
      if (this.bridge === bridge) this.bridge = null;
    };
  }

  current(): ModelRouterRuntimeBridge | null {
    return this.bridge;
  }
}
