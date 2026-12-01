/**
 * J3. An objective is at risk once this share of its error budget is spent and
 * before it is overspent: still met, and close to not being.
 */
export const AT_RISK_CONSUMED_PERCENT = 80;

/** From an evaluation's `budget_remaining_percent`; null (not evaluated) is not at risk. */
export function isBudgetAtRisk(remainingPercent: number | null | undefined): boolean {
  if (remainingPercent === null || remainingPercent === undefined || !Number.isFinite(remainingPercent)) return false;
  return remainingPercent >= 0 && remainingPercent <= 100 - AT_RISK_CONSUMED_PERCENT;
}
