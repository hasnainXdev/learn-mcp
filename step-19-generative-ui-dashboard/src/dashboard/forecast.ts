// A forecast the person can check: a straight line fitted (least squares) through the last few months'
// revenue, continued forward. It is an ESTIMATE and is always labelled as one. It knows nothing about
// seasons, promotions or what a customer says they will order, so it is a rough guide, not a promise.

export function projectLinear(values: number[], ahead: number): number[] {
  const n = values.length;
  if (n < 3 || ahead < 1) return [];
  const xMean = (n - 1) / 2;
  const yMean = values.reduce((a, b) => a + b, 0) / n;
  let numerator = 0;
  let denominator = 0;
  values.forEach((y, x) => {
    numerator += (x - xMean) * (y - yMean);
    denominator += (x - xMean) ** 2;
  });
  const slope = denominator === 0 ? 0 : numerator / denominator;
  const intercept = yMean - slope * xMean;
  // Revenue cannot be negative, so a steep fall stops at zero.
  return Array.from({ length: ahead }, (_, i) => Math.max(0, Math.round((intercept + slope * (n + i)) * 100) / 100));
}
