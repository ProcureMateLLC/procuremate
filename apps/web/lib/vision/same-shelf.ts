/**
 * Same-shelf merging for the PHOTO capture flow (PM-421).
 *
 * The merge rule itself lives in `dedupeSameShelfItems` (max count per product
 * across frames — right for several views of ONE shelf, wrong for different
 * shelves) and until now only ran for video uploads. This adapter lets the
 * capture UI run the SAME rule over the review rows it pools from the scan
 * endpoints — one merge rule, never a re-implementation — after the user has
 * explicitly said the photos show one shelf.
 *
 * It runs client-side over the pooled rows on purpose: a big batch is split
 * across several batch-scan requests, and per-request merging would still
 * double-count a product that appears in two chunks.
 */

import type { CountConfidence } from '@procuremate/shared-types';
import { dedupeSameShelfItems } from './dedupe';
import type { VisionItem } from './normalize';
import type { CountSource } from './count';

/** The structural slice of a review row the merge needs. */
export interface SameShelfDetection {
  name: string;
  quantity: number | null;
  brand?: string | null;
  codes?: string[];
  count_confidence?: CountConfidence | null;
  count_source?: CountSource | null;
}

export interface SameShelfMergeResult<T> {
  items: T[];
  /** How many rows were folded away (0 = no product appeared twice). */
  merged: number;
}

export function mergeSameShelfDetections<T extends SameShelfDetection>(
  items: T[],
): SameShelfMergeResult<T> {
  const adapted: VisionItem[] = items.map((item) => ({
    product_name: item.name,
    ...(item.brand != null ? { brand: item.brand } : {}),
    quantity: item.quantity,
    visible_codes: item.codes ?? [],
    // The rule needs a confidence too; a row that made no claim rides along as
    // the pessimistic value so it can never lift a merged group to 'high'.
    count_confidence: item.count_confidence ?? 'low',
    ...(item.count_source != null ? { count_source: item.count_source } : {}),
    raw_item: item,
  }));

  // A product seen in only one photo is returned untouched by the rule (a group
  // of one is identity), so the confidence default above must not leak back out as
  // findings — "no claim" is not "low confidence", the same distinction the
  // quantity line below draws between "couldn't count" and "zero on the shelf".
  const untouched = new Set<VisionItem>(adapted);

  const out = dedupeSameShelfItems(adapted).map((rep) => {
    // Set by the adapter on every row above; `dedupeSameShelfItems` carries it
    // through by spreading the representative. If that ever stops being true,
    // fail loudly here rather than returning corrupted review rows.
    if (rep.raw_item === undefined) {
      throw new Error('same-shelf merge lost raw_item — dedupeSameShelfItems dropped it');
    }
    const original = rep.raw_item as T;
    const isSingleton = untouched.has(rep);
    return {
      ...original,
      quantity: rep.quantity,
      codes: rep.visible_codes,
      count_confidence: isSingleton ? (original.count_confidence ?? null) : rep.count_confidence,
      count_source: isSingleton ? (original.count_source ?? null) : (rep.count_source ?? null),
    };
  });

  return { items: out, merged: items.length - out.length };
}
