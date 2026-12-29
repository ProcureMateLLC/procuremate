import { canonicalCodes, type VisionItem } from '@/lib/vision/normalize';

/**
 * Collapse per-frame duplicates when every frame shows the SAME shelf — the
 * video-scan case, where sampled frames would otherwise each contribute a row
 * for the same physical stock and sum to a wild overcount. Per (product) group
 * the count is the MAX across frames (undercounting dominates per-frame vision
 * error, so max beats mean), kept `high` only when every frame agreed on the
 * number and was itself high — any disagreement is exactly the uncertainty the
 * review UI's "check count" flag exists for.
 *
 * Identity: the first canonical code when one was read (a UPC beats a name),
 * else the case-insensitive (product_name, brand) pair.
 */
export function dedupeSameShelfItems(items: VisionItem[]): VisionItem[] {
  const groups: VisionItem[][] = [];
  // Either alias (a canonical code, or the name|brand pair) claims the group,
  // so a frame that read the UPC still merges with a frame that only saw the name.
  const groupByAlias = new Map<string, VisionItem[]>();
  for (const it of items) {
    const nameKey = `name:${it.product_name.trim().toLowerCase()}|${(it.brand ?? '').trim().toLowerCase()}`;
    const aliases = [...canonicalCodes(it.visible_codes).map((c) => `code:${c}`), nameKey];
    let group = aliases.map((a) => groupByAlias.get(a)).find((g) => g !== undefined);
    if (!group) {
      group = [];
      groups.push(group);
    }
    group.push(it);
    for (const alias of aliases) groupByAlias.set(alias, group);
  }

  return groups.map((group) => {
    // A group of one is returned by identity, and a merged row spreads its
    // representative: both are load-bearing for `mergeSameShelfDetections`,
    // which round-trips its caller's row through `raw_item` and tells a
    // singleton from a merge by that identity. Synthesizing a row here, or
    // deleting `raw_item` the way the disagreement branch deletes the detector
    // fields, would break the photo-merge path.
    if (group.length === 1) return group[0]!;
    // Unknown is not zero: retain null if every frame is uncountable, otherwise
    // use the largest observed count and mark disagreement for human review.
    const representative = group.reduce((best, it) =>
      (it.quantity ?? -1) > (best.quantity ?? -1) ? it : best,
    );
    const agreed = group.every(
      (it) =>
        it.quantity !== null &&
        it.quantity === representative.quantity &&
        it.count_confidence === 'high',
    );
    const codes = [...new Set(group.flatMap((it) => it.visible_codes))];
    const merged: VisionItem = {
      ...representative,
      count_confidence: agreed ? 'high' : 'low',
      visible_codes: codes,
    };
    // The detector's verdict belongs to the representative FRAME, not to the merged
    // row. Once frames disagree we publish a count no detector ever confirmed, so the
    // evidence must not ride along — otherwise the row asserts `detector_confirmed`
    // beside `count_confidence: 'low'`, a pair the contract says cannot exist.
    if (!agreed) {
      delete merged.count_source;
      delete merged.detector_count;
    }
    return merged;
  });
}
