import type { MobileScanCommitReceipt } from '@procuremate/shared-types';

export type RecountSummaryLine = Readonly<{
  name: string;
  previous: number;
  counted: number;
  delta: number;
}>;

export type RecountSummary = Readonly<{
  headline: string;
  lines: readonly RecountSummaryLine[];
}>;

/**
 * The gap as a finding (spec C3): what a saved room count actually changed,
 * read straight off the commit receipt. `applied` holds only the lines whose
 * count differed; every other line matched and wrote nothing, so an empty
 * `applied` IS the reward. The component renders the numbers — this only
 * decides them.
 */
export function summarizeRecountReceipt(
  receipt: MobileScanCommitReceipt,
  items: readonly Readonly<{ id: string; name: string }>[],
): RecountSummary {
  const nameById = new Map(items.map((item) => [item.id, item.name]));
  const lines = receipt.applied.map((applied) => ({
    name: nameById.get(applied.inventory_item_id) ?? 'Item',
    previous: applied.previous_quantity,
    counted: applied.counted_quantity,
    delta: applied.counted_quantity - applied.previous_quantity,
  }));
  const headline =
    lines.length === 0 ? 'Every line matched' : `${lines.length} of ${receipt.line_count} differed`;
  return { headline, lines };
}
