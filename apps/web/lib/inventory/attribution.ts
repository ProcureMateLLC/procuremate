/**
 * Shrinkage / accountability view-model (PM-266 Phase 4). Who removed what, and
 * which items show unexplained/abusive out-flow — the theft pain Harbor flagged as
 * their #1 ask.
 *
 * `Attribution` is the frozen contract from `GET /api/inventory/[id]/attribution`
 * (per item). Pure + Supabase-free so the rollup is unit-tested directly. (The
 * org-level summary route and its `buildOrgShrinkage` rollup were removed
 * 2026-09-06 — no surface ever fetched them.)
 */

export interface PersonOutflow {
  actorName: string;
  outUnits: number;
}

interface FlaggedItem {
  itemName: string;
  outUnits: number;
  window: string; // e.g. "this week"
}

export interface Attribution {
  byPerson: PersonOutflow[];
  flaggedItems: FlaggedItem[];
}

// Sort a per-item "Removed by" breakdown heaviest-first so the biggest remover
// reads at the top.
export function sortByOutflow(people: PersonOutflow[]): PersonOutflow[] {
  return [...people].sort((a, b) => b.outUnits - a.outUnits);
}
