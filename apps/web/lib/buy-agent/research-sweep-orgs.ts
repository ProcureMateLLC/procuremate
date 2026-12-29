/**
 * Which workspaces the scheduled price-research sweeps spend AI credit and
 * Tavily calls on, and in what order. Pure: `research-sweep-orgs-load.ts`
 * reads the rows.
 *
 * A workspace is skipped when it is soft-deleted, when its subscription is
 * over (`canceled` or `locked`), or when nobody uses it (no active member).
 * Once billing is enforced, every workspace the app itself locks is skipped
 * too (a failed payment, an expired trial without a card): the same switch
 * and `isWorkspaceLocked` rule the app layout applies. Until then an expired
 * trial still uses the app, so it keeps its research; QA Test Facility, one
 * of the CI workspaces, is one.
 *
 * The rest go least recently swept first, never-swept first, ties by id, so a
 * per-run cap rotates through every workspace instead of researching the same
 * ones on every run.
 */
import { isWorkspaceLocked } from '@/lib/billing/check';
import type { BillingStatus } from '@/lib/billing/status';

export interface ResearchSweepOrg {
  id: string;
  deletedAt: string | null;
  billingStatus: string;
  trialEndsAt: string;
  hasPaymentMethod: boolean;
  /** Members whose access has not been removed (`users.removed_at` is null). */
  activeMembers: number;
  /** When this sweep last ran for the workspace (epoch ms); null when it never has. */
  lastSweptAt: number | null;
}

export type ResearchSkipReason = 'deleted' | 'billingLocked' | 'noMembers';

export interface ResearchSweepOptions {
  /** `BILLING_ENFORCEMENT_ENABLED === 'true'`. */
  billingEnforced: boolean;
}

export interface ResearchSweepPlan {
  /** Workspaces to research, in the order to research them. */
  queue: string[];
  skipped: Record<ResearchSkipReason, number>;
}

/** Billing states that end research whatever the enforcement switch says. */
const ENDED_STATUSES: readonly BillingStatus[] = ['canceled', 'locked'];

/** Why a workspace gets no research, or null when it does. One reason each. */
export function researchSkipReason(
  org: ResearchSweepOrg,
  opts: ResearchSweepOptions,
): ResearchSkipReason | null {
  if (org.deletedAt !== null) return 'deleted';
  if (ENDED_STATUSES.some((status) => status === org.billingStatus)) return 'billingLocked';
  if (
    opts.billingEnforced &&
    isWorkspaceLocked({
      billing_status: org.billingStatus,
      trial_ends_at: org.trialEndsAt,
      has_payment_method: org.hasPaymentMethod,
    })
  ) {
    return 'billingLocked';
  }
  if (org.activeMembers < 1) return 'noMembers';
  return null;
}

export function planResearchSweep(
  orgs: readonly ResearchSweepOrg[],
  opts: ResearchSweepOptions,
): ResearchSweepPlan {
  const skipped: Record<ResearchSkipReason, number> = {
    deleted: 0,
    billingLocked: 0,
    noMembers: 0,
  };
  const eligible: ResearchSweepOrg[] = [];
  for (const org of orgs) {
    const reason = researchSkipReason(org, opts);
    if (reason) skipped[reason] += 1;
    else eligible.push(org);
  }
  eligible.sort(leastRecentlySweptFirst);
  return { queue: eligible.map((org) => org.id), skipped };
}

function leastRecentlySweptFirst(a: ResearchSweepOrg, b: ResearchSweepOrg): number {
  if (a.lastSweptAt !== b.lastSweptAt) {
    if (a.lastSweptAt === null) return -1;
    if (b.lastSweptAt === null) return 1;
    return a.lastSweptAt - b.lastSweptAt;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * A sweep stamp as epoch ms. The sweeps write an ISO string and their own
 * interval gates treat anything else, or a date that does not parse, as never
 * swept; so does this.
 */
export function parseLastSweptAt(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const at = new Date(value).getTime();
  return Number.isFinite(at) ? at : null;
}
