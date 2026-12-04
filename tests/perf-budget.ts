const decimal = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

export function perfBudget(base: number): number {
  const value = process.env.LYO_PERF_BUDGET_SCALE?.trim() ?? "1";
  const scale = Number(value);
  if (!decimal.test(value) || !Number.isFinite(scale) || scale < 1) {
    throw new Error("LYO_PERF_BUDGET_SCALE must be a finite number >= 1");
  }
  return Math.min(base * scale, Number.MAX_VALUE);
}
