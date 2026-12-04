import { afterEach, describe, expect, it, vi } from "vitest";
import { perfBudget } from "./perf-budget";

afterEach(() => vi.unstubAllEnvs());

describe("performance budget scale", () => {
  it.each([
    [undefined, 50],
    ["1", 50],
    ["4", 200],
    [" 1.5e0 ", 75],
  ] as const)("uses %s for the scale", (value, budget) => {
    vi.stubEnv("LYO_PERF_BUDGET_SCALE", value);
    expect(perfBudget(50)).toBe(budget);
  });

  it.each(["", "0.01", "-1", "NaN", "Infinity", "1e999", "0x4", "4x"])(
    "rejects the invalid scale %j",
    (value) => {
      vi.stubEnv("LYO_PERF_BUDGET_SCALE", value);
      expect(() => perfBudget(50)).toThrow(
        "LYO_PERF_BUDGET_SCALE must be a finite number >= 1",
      );
    },
  );
});
