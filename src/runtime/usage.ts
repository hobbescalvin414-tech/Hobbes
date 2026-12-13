import type { CostAccumulator, ProviderUsage, ProviderUsageDelta, UsageAccumulator } from "./types";

export function addTokens(total: ProviderUsage, delta: ProviderUsageDelta): void {
  total.inputTokens += delta.inputTokens;
  total.outputTokens += delta.outputTokens;
  total.totalTokens += delta.totalTokens;
  for (const key of ["cacheReadTokens", "cacheWriteTokens", "reasoningTokens"] as const) {
    if (delta[key] !== undefined) total[key] = (total[key] ?? 0) + delta[key];
  }
}

export function createUsageAccumulator(): UsageAccumulator & { readonly reported: boolean } {
  let reported = false;
  const value: ProviderUsage = {
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    providerRequests: 0
  };
  return {
    get reported() { return reported; },
    addRequest() { value.providerRequests += 1; },
    addUsage(usage) {
      reported = true;
      addTokens(value, usage);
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
