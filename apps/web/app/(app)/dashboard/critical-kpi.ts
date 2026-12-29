/**
 * The Home "Critical — restock now" card's sub-line and destination (PM-639).
 *
 * An item counts as short only against a target (PM-432), so with items but no
 * target anywhere the engine has nothing to measure, and "Nothing critical" would
 * be a healthy message nobody earned. That case says so and opens Inventory, where
 * targets are set. Otherwise the card reads as before.
 */
export function criticalKpi({
  criticalCount,
  restockEnabled,
  trackedRows,
  rowsWithTarget,
}: {
  /** Distinct products the facility is net short on (the engine's buy count). */
  criticalCount: number;
  restockEnabled: boolean;
  /** Active item rows the engine read. */
  trackedRows: number;
  /** Of those, rows with a real target (reorder point above 0). */
  rowsWithTarget: number;
}): { sub: string; href: string } {
  if (trackedRows > 0 && rowsWithTarget === 0) {
    return { sub: 'Targets not configured', href: '/inventory' };
  }
  // What's critically short is worth knowing either way; Inventory is where a
  // gated user acts on it (see it, and move stock between rooms).
  const href = restockEnabled ? '/buy?filter=critical' : '/inventory';
  return { sub: criticalCount > 0 ? 'Short facility-wide' : 'Nothing critical', href };
}
