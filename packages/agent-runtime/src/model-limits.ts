/**
 * Shared model token-limit validation for Pi session specs (broker, direct and
 * RPC ingress): limits are optional positive safe integers and maxTokens must
 * not exceed contextWindow when both are declared.
 */
export function validModelTokenLimits(contextWindow: unknown, maxTokens: unknown): boolean {
  if (contextWindow !== undefined && !isPositiveSafeInteger(contextWindow)) return false;
  if (maxTokens !== undefined && !isPositiveSafeInteger(maxTokens)) return false;
  if (contextWindow !== undefined && maxTokens !== undefined) {
    return maxTokens <= contextWindow;
  }
  return true;
}

function isPositiveSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
