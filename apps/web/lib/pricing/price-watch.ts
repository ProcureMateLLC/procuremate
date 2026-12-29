import { formatMicros } from '@/lib/ai-credit/balance';
import type { PriceCheckFailure } from './price-freshness';

/**
 * Watched stores (PM-540). Pure: which watched (product, store) pairs the
 * weekly sweep checks this run, where a found price is written, what the check
 * records, and what one check costs. `runner.ts` does the reads and writes.
 */

/**
 * When watched stores are checked, as every surface says it. The pricing sweep
 * runs once a week (vercel.json, tied by a test), but a run that reaches its cap
 * or its time budget leaves pairs for the next one — so no exact time is
 * promised.
 */
export const WATCH_SCHEDULE_LINE = 'Watched stores are checked about once a week.';

/**
 * A watch is due again this many days after its last attempt. Six, not seven:
 * last week's check started a few minutes into that run, so exactly seven days
 * would not have passed when this week's run begins.
 */
export const WATCH_DUE_AFTER_DAYS = 6;

/**
 * Checks started per run. Watched checks must start and finish inside the
 * sweep's first 120 s (a hard stop) and each web-search check takes 15–30 s, so
 * 16–32 fit four at a time; this is the ceiling. Pairs past it stay due and go
 * first next week, showing their price date meanwhile.
 */
export const WATCH_RUN_CAP = 40;

/** Stores one product may watch; mirrors set_price_watches' own limit. */
export const MAX_WATCHED_STORES = 20;

const DAY_MS = 86_400_000;

export interface DueWatch {
  id: string;
  organizationId: string;
  canonicalItemId: string | null;
  inventoryItemId: string | null;
  vendorId: string;
  lastAttemptAt: string | null;
}

export interface StockRow {
  id: string;
  organizationId: string;
  canonicalItemId: string | null;
  displayName: string;
  category: string | null;
  createdAt: string;
}

/** A current vendor_prices row: this store has a price on this stock row. */
export interface CurrentPrice {
  vendorId: string;
  inventoryItemId: string;
}

export interface PlannedCheck {
  watchId: string;
  organizationId: string;
  vendorId: string;
  /** The stock row the research describes (the first write target). */
  subject: StockRow;
  /** Every stock row the found price is written to. */
  writeTargetIds: string[];
}

interface WatchPlan {
  checks: PlannedCheck[];
  /** Due watches whose product is no longer stocked; the sweep switches them off. */
  orphanWatchIds: string[];
  /** More checks were due than the cap allows. */
  capped: boolean;
}

function isDue(watch: DueWatch, nowMs: number): boolean {
  if (watch.lastAttemptAt === null) return true;
  const since = nowMs - Date.parse(watch.lastAttemptAt);
  // An unreadable timestamp is checked rather than skipped forever.
  return !(since < WATCH_DUE_AFTER_DAYS * DAY_MS);
}

function byAge(a: StockRow, b: StockRow): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/** Never attempted first, then the longest-waiting; watch id breaks ties. */
function byWait(a: DueWatch, b: DueWatch): number {
  if (a.lastAttemptAt !== b.lastAttemptAt) {
    if (a.lastAttemptAt === null) return -1;
    if (b.lastAttemptAt === null) return 1;
    return Date.parse(a.lastAttemptAt) - Date.parse(b.lastAttemptAt);
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

function productRows(watch: DueWatch, stockRows: readonly StockRow[]): StockRow[] {
  return stockRows
    .filter(
      (row) =>
        row.organizationId === watch.organizationId &&
        (watch.canonicalItemId !== null
          ? row.canonicalItemId === watch.canonicalItemId
          : row.id === watch.inventoryItemId),
    )
    .sort(byAge);
}

export function planWatchedChecks(input: {
  watches: readonly DueWatch[];
  stockRows: readonly StockRow[];
  currentPrices: readonly CurrentPrice[];
  now: string;
  cap: number;
}): WatchPlan {
  const nowMs = Date.parse(input.now);
  const priced = new Set(input.currentPrices.map((p) => `${p.vendorId}:${p.inventoryItemId}`));
  const orphanWatchIds: string[] = [];
  const planned = new Map<DueWatch, PlannedCheck>();

  for (const watch of input.watches) {
    if (!isDue(watch, nowMs)) continue;
    const rows = productRows(watch, input.stockRows);
    const oldest = rows[0];
    if (!oldest) {
      orphanWatchIds.push(watch.id);
      continue;
    }
    // Every row already holding a price from this store gets the new one: the
    // demote trigger works per (store, row), so a sibling row left out would
    // keep showing the stale price as current.
    const holders = rows.filter((row) => priced.has(`${watch.vendorId}:${row.id}`));
    const targets = holders.length > 0 ? holders : [oldest];
    planned.set(watch, {
      watchId: watch.id,
      organizationId: watch.organizationId,
      vendorId: watch.vendorId,
      subject: targets[0]!,
      writeTargetIds: targets.map((row) => row.id),
    });
  }

  // Each workspace's queue, most overdue first; workspaces take turns, led by
  // whichever has the most overdue check, so one large workspace cannot use a
  // whole run.
  const queues = new Map<string, DueWatch[]>();
  for (const watch of [...planned.keys()].sort(byWait)) {
    const queue = queues.get(watch.organizationId) ?? [];
    queue.push(watch);
    queues.set(watch.organizationId, queue);
  }
  const ordered: PlannedCheck[] = [];
  const rounds = Math.max(0, ...[...queues.values()].map((q) => q.length));
  for (let round = 0; round < rounds; round++) {
    for (const queue of queues.values()) {
      const watch = queue[round];
      if (watch) ordered.push(planned.get(watch)!);
    }
  }

  return {
    checks: ordered.slice(0, input.cap),
    orphanWatchIds,
    capped: ordered.length > input.cap,
  };
}

export type CheckOutcome =
  | { ok: true; costMicros: number | null }
  | { ok: false; reason: PriceCheckFailure; costMicros: number | null };

interface AttemptPatch {
  last_attempt_at: string;
  last_failure_reason: PriceCheckFailure | null;
  last_success_at?: string;
  last_check_cost_micros?: number;
}

/**
 * What one check records on its watch. A failure never touches
 * `last_success_at` (nor the old price, which the runner leaves alone), and a
 * check with no metered cost keeps the last known one.
 */
export function attemptPatch(outcome: CheckOutcome, now: string): AttemptPatch {
  return {
    last_attempt_at: now,
    ...(outcome.ok ? { last_success_at: now } : {}),
    last_failure_reason: outcome.ok ? null : outcome.reason,
    ...(outcome.costMicros === null ? {} : { last_check_cost_micros: outcome.costMicros }),
  };
}

/**
 * What one store check costs, measured: the median of this workspace's own
 * recorded check costs (what the meter actually charged). Null until one check
 * has been measured — never a guess.
 */
export function estimateCheckCostMicros(costs: readonly number[]): number | null {
  const sorted = costs.filter((c) => Number.isFinite(c) && c >= 0).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? Math.round((sorted[mid - 1]! + sorted[mid]!) / 2) : sorted[mid]!;
}

/** The credit line shown before anyone turns watching on. */
export function checkCostLine(micros: number | null): string {
  if (micros === null) return 'Each store check is one AI price search, paid from your AI credit.';
  // formatMicros rounds to the cent, which would call a real cost "$0.00".
  if (micros < 5_000) return 'Each store check uses less than $0.01 of your AI credit.';
  return `Each store check uses about ${formatMicros(micros)} of your AI credit.`;
}
