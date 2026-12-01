import { describe, expect, it } from "vitest";
import { isBudgetAtRisk } from "./sloBudget";

describe("isBudgetAtRisk", () => {
  it.each([
    [100, false],
    [20.01, false],
    [20, true],
    [5, true],
    [0, true],
    [-0.5, false],
    [null, false],
    [undefined, false],
    [Number.NaN, false],
  ])("%s percent left: %s", (remaining, atRisk) => {
    expect(isBudgetAtRisk(remaining)).toBe(atRisk);
  });
});
