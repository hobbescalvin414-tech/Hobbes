import type { CostAccumulator, ProviderUsage, UsageAccumulator } from "./types";

export function createUsageAccumulator(): UsageAccumulator {
  const value: ProviderUsage = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    providerRequests: 0
  };
  return {
    addRequest() { value.providerRequests += 1; },
    addUsage(usage) {
      value.inputTokens += usage.inputTokens;
      value.outputTokens += usage.outputTokens;
      value.totalTokens += usage.totalTokens;
    },
    snapshot() { return { ...value }; }
  };
}

export function createCostAccumulator(): CostAccumulator {
  let total = 0;
  let hasCost = false;
  return {
    addUsd(amount) {
      if (!Number.isFinite(amount) || amount < 0) return;
      total += amount;
      hasCost = true;
    },
    snapshotUsd() { return hasCost ? total : undefined; }
  };
}
