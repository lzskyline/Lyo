const decimal = /^[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?$/;

function sampleCount(): number {
  const value = process.env.LYO_PERF_BUDGET_SAMPLES?.trim() ?? "3";
  const samples = Number(value);
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(samples) || samples < 1) {
    throw new Error("LYO_PERF_BUDGET_SAMPLES must be a positive integer");
  }
  return samples;
}

function scaledBudget(base: number): number {
  const value = process.env.LYO_PERF_BUDGET_SCALE?.trim() ?? "1";
  const scale = Number(value);
  if (!decimal.test(value) || !Number.isFinite(scale) || scale < 1) {
    throw new Error("LYO_PERF_BUDGET_SCALE must be a finite number >= 1");
  }
  return Math.min(base * scale, Number.MAX_VALUE);
}

/** Return the scaled budget, or the median of repeated measurements when a sampler is provided. */
export function perfBudget(
  base: number,
  measure?: (sample: number) => number,
): number {
  const budget = scaledBudget(base);
  if (!measure) return budget;
  const samples = sampleCount();
  const values = Array.from({ length: samples }, (_, sample) => {
    const value = measure(sample);
    if (!Number.isFinite(value))
      throw new Error("perfBudget sampler must return a finite number");
    return value;
  }).sort((left, right) => left - right);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 === 1
    ? values[middle]
    : (values[middle - 1] + values[middle]) / 2;
}
