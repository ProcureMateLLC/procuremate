// @vitest-environment node
/**
 * Drift guard: holds SUPPORTED_RETAILERS to the retailers Zinc will actually
 * order from on the customer's own account.
 *
 * The list is correct the day it is written and has no reason to stay correct.
 * If Zinc drops own-account support for a store we offer, this fails in CI
 * instead of a customer discovering it on the money path.
 *
 * Calls a PUBLIC endpoint — no API key, so it runs on every CI run, including
 * forks.
 *
 * THE TWO DIRECTIONS OF DRIFT ARE NOT EQUALLY URGENT, and the assertions differ
 * accordingly:
 *
 *   - We offer a store Zinc WON'T order on the user's own account → hard fail.
 *     That is a Connect button that cannot work: the bug this file exists for.
 *   - Zinc offers a store WE don't → warn only. Nobody is hurt by us being
 *     behind, and failing here would turn a third party's release schedule into
 *     a red build on every open PR, which is how drift guards get deleted.
 *
 * A skip must never be mistakable for a pass, so every skip path carries a
 * reason and prints it. An endpoint that has MOVED (401/403/404/410) is not
 * "a third party being down" — it means this guard is dead and no code change
 * will ever notice, so that fails loudly instead of skipping.
 */
import { appendFileSync } from 'node:fs';
import { describe, expect, it, beforeAll } from 'vitest';
import { SUPPORTED_RETAILERS, type RetailerKey } from '@/lib/ordering/retailer';

const CATALOG_URL = 'https://api.zinc.com/retailers?limit=1000';

interface CatalogEntry {
  retailer: string;
  use_your_account: boolean;
  supported_countries: string[];
}

function isCatalogEntry(r: unknown): r is CatalogEntry {
  const e = r as CatalogEntry | null;
  return (
    typeof e?.retailer === 'string' &&
    typeof e?.use_your_account === 'boolean' &&
    Array.isArray(e?.supported_countries)
  );
}

let ownAccountUS: string[] | null = null;
let skipReason: string | null = null;

/**
 * Writes straight to stderr, NOT console.warn: Vitest 4 suppresses console
 * output for passing tests, so a `console.warn` here would be invisible — which
 * is the precise failure this notice exists to prevent. Verified by probe.
 *
 * Also appends to the GitHub step summary when running in Actions, following
 * the precedent set by the skipped-E2E notice in .github/workflows/test.yml.
 */
function notice(message: string): void {
  process.stderr.write(`[catalog-drift] ${message}\n`);
  const summary = process.env.GITHUB_STEP_SUMMARY;
  if (summary) {
    try {
      appendFileSync(summary, `\n### ⚠️ Zinc catalog drift guard\n\n${message}\n`);
    } catch {
      // A summary we couldn't write is not worth failing the run over — the
      // stderr line above is the primary channel.
    }
  }
}

function skipped(reason: string): void {
  skipReason = reason;
  notice(`SKIPPED — ${reason}. SUPPORTED_RETAILERS was NOT verified against Zinc.`);
}

beforeAll(async () => {
  let payload: unknown;
  try {
    const res = await fetch(CATALOG_URL, { signal: AbortSignal.timeout(15_000) });
    // A moved or newly-authenticated endpoint kills this guard permanently.
    // Fail rather than skip, so it is fixed instead of quietly rotting.
    if ([401, 403, 404, 410].includes(res.status)) {
      throw new Error(
        `Zinc's public catalog returned ${res.status}. This guard now checks nothing — ` +
          `find the new endpoint or delete the test, but do not leave it skipping.`,
      );
    }
    if (!res.ok) return skipped(`catalog returned ${res.status}`);
    payload = await res.json();
  } catch (err) {
    if (err instanceof Error && err.message.startsWith("Zinc's public catalog")) throw err;
    // Bind the error: an unbound `catch {}` would hide a typo in this file as
    // readily as it hides a DNS failure.
    return skipped(`catalog fetch failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  const list = (payload as { retailers?: unknown })?.retailers;
  if (!Array.isArray(list) || list.length === 0) {
    return skipped('catalog payload had no `retailers` array');
  }

  // Paginated response ⇒ a partial set ⇒ false drift. Skip rather than lie.
  const total = (payload as { total?: unknown })?.total;
  if (typeof total === 'number' && total !== list.length) {
    return skipped(`catalog is paginated (${list.length} of ${total})`);
  }

  // Only the well-formed entries can answer the question — but do NOT abandon
  // the check because some unrelated store has a shape we didn't expect. One
  // malformed florist must not disable the guard for Home Depot.
  const entries = list.filter(isCatalogEntry);
  if (entries.length === 0) return skipped('no catalog entry matched the expected shape');
  if (entries.length !== list.length) {
    notice(
      `${list.length - entries.length}/${list.length} catalog entries had an unexpected shape ` +
        `and were ignored. If a store we offer is among them, this guard is under-reporting.`,
    );
  }

  ownAccountUS = entries
    .filter((r) => r.use_your_account && r.supported_countries.includes('US'))
    .map((r) => r.retailer)
    .sort();
}, 30_000);

describe('Zinc catalog drift', () => {
  it('every store we offer is still own-account orderable at Zinc', (ctx) => {
    if (ownAccountUS === null) {
      ctx.skip(skipReason ?? 'catalog unavailable');
      return;
    }
    const gone = SUPPORTED_RETAILERS.filter((r) => !ownAccountUS!.includes(r));
    expect(
      gone,
      `Zinc no longer supports own-account ordering for: ${gone.join(', ')}. Customers see a ` +
        `Connect button that cannot work. Remove from lib/ordering/retailer.ts and handle any ` +
        `existing retailer_connections rows —.`,
    ).toEqual([]);
  });

  it('reports stores Zinc supports that we do not offer', (ctx) => {
    if (ownAccountUS === null) {
      ctx.skip(skipReason ?? 'catalog unavailable');
      return;
    }
    const unoffered = ownAccountUS.filter(
      (r) => !(SUPPORTED_RETAILERS as readonly string[]).includes(r as RetailerKey),
    );
    if (unoffered.length) {
      notice(
        `Zinc now supports own-account ordering for stores we do not offer: ` +
          `${unoffered.join(', ')}. Safe to ignore; adding one is a product decision.`,
      );
    }
    // Deliberately no assertion — being behind Zinc is not a defect.
    expect(true).toBe(true);
  });
});
