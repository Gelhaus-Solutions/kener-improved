/** Equal weights that sum to exactly 1, which a group monitor requires. */
export function equalWeights(count: number): number[] {
  const each = Math.floor((1 / count) * 1e6) / 1e6;
  const weights = Array.from({ length: count }, () => each);
  weights[count - 1] = Math.round((1 - each * (count - 1)) * 1e6) / 1e6;
  return weights;
}
