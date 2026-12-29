/**
 * The decision a person has to make on an Argus recommendation, reduced to the
 * strings a card renders (spec 04 §8).
 *
 * A recommendation is created `active` and only `accept_recommendation` moves it
 * to `accepted` — which is what unlocks Mark purchased, the Orders tab, Receiving
 * and realized savings. Nothing rendered that decision before, so every rec sat
 * at `active` forever and the whole downstream ledger was unreachable.
 *
 * Pure on purpose: the visible logic is unit-tested without a browser, and the
 * approval wording follows the recommendation’s persisted verdict.
 */
import type { ShopCardVM } from './shop-card-vm';

export interface RecDecisionModel {
  recId: string;
  /** Approve outright, or send the buyer to look at it first. */
  primaryAction: 'Approve' | 'Review';
  /** Argus's reasoning, verbatim. */
  why: string | null;
  /** e.g. "Saves about $1,240/yr" — omitted unless the saving is positive. */
  savingsLine: string | null;
}

export function buildRecDecision(vm: ShopCardVM): RecDecisionModel | null {
  if (!vm.recId) return null;

  // A rec written before the verdict layer has no verdict; it is still
  // approvable, so fall back to the plain Approve wording rather than hiding
  // the decision entirely.
  return {
    recId: vm.recId,
    primaryAction: vm.verdict === 'MANUAL_REVIEW_REQUIRED' ? 'Review' : 'Approve',
    why: vm.why,
    savingsLine:
      vm.savings != null && vm.savings > 0
        ? `Saves about $${Math.round(vm.savings).toLocaleString('en-US')}/yr`
        : null,
  };
}
