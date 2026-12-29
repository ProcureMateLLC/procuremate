import type { MobileScanCommitLine } from '@procuremate/shared-types';
import type { ItemIdentityChoice } from '../inventory/item-identity-picker';
import type { RecountLine } from './room-lines';

/** Moves a reviewed count to the corrected identity in the same count transaction. */
export function planIdentityCounts(
  lines: readonly RecountLine[],
  drafts: Readonly<Record<string, string>>,
  corrections: Readonly<Record<string, ItemIdentityChoice>>,
): MobileScanCommitLine[] {
  const counts = new Map(lines.map((line) => [line.id, Number(drafts[line.id])]));
  const targets = new Set<string>();
  for (const [sourceId, choice] of Object.entries(corrections)) {
    if (choice.id === null) throw new Error('Name the new item before saving its count.');
    if (choice.id === sourceId) continue;
    if (targets.has(choice.id) || corrections[choice.id] !== undefined) {
      throw new Error('Two corrections use the same item. Check the item choices before saving.');
    }
    if (!counts.has(sourceId)) throw new Error('The corrected item is no longer in this room.');
    targets.add(choice.id);
    counts.set(sourceId, 0);
    counts.set(choice.id, Number(drafts[sourceId]));
  }
  return [...counts].map(([inventory_item_id, counted_quantity]) => ({
    inventory_item_id,
    counted_quantity,
  }));
}
