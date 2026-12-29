/**
 * Integer-cent arithmetic shared by the carts (the web drawer and the phone's
 * checkout) and the order routes (server). Pure on purpose — no node imports —
 * so every client computes the exact total the server will recompute and they
 * can never disagree by a cent.
 */

/** Headroom over the reviewed total, absorbing tax and small price drift. */
export const MAX_PRICE_TOLERANCE = 0.05;

export function toCents(dollars: number): number {
  // Two sources of float error to kill, not one:
  //   (0.1 + 0.2) * 100          -> 30.000000000000004  (scaling the sum)
  //   34.995     * 100           -> 3499.4999999999995  (an exact half-cent
  //                                 that Math.round would take DOWN to 3499)
  // Pack-amortized unit costs land on halves routinely ($34.99 over a 2-pack),
  // so snapping the scaled value to 6 decimals before rounding is what makes
  // this true decimal half-up rounding rather than float-dependent.
  return Math.round(Number((dollars * 100).toFixed(6)));
}

export function computeMaxPriceCents(
  lines: readonly { unitPriceCents: number; quantity: number }[],
  tolerance: number = MAX_PRICE_TOLERANCE,
): number {
  const subtotal = lines.reduce((sum, l) => sum + l.unitPriceCents * l.quantity, 0);
  // Ceil so the cap is never a cent below the amount the user approved.
  return Math.ceil(subtotal * (1 + tolerance));
}
