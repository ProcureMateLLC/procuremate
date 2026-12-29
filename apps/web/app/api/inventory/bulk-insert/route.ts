import { type NextRequest } from 'next/server';
import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { requireUnlockedWorkspace } from '@/lib/billing/guard';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { captureScanIdentifiers } from '@/lib/inventory/capture-identifiers-load';
import { loadCanonicalCatalog } from '@/lib/inventory/canonical-catalog-load';
import { matchCanonical } from '@/lib/inventory/match-canonical';
import { seedRecommendedPars } from '@/lib/par/seed-pars-load';
import { logger } from '@/lib/logger';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createInventoryItem, updateInventoryMetadata } from '@/lib/inventory/writes';
import { BODY_LIMIT_DEFAULT } from '@/lib/api/body-limit';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { assertSameOrigin } from '@/lib/api/csrf';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const maxDuration = 300;

const schema = z.object({
  items: z
    .array(
      z.object({
        name: z.string().min(1).max(200),
        quantity: z.number().int().min(0),
        unit: z.string().max(50).optional(),
        // Product codes the scan read off the label (PM-418). Optional and
        // inert to the insert itself — they only feed the silent identifier
        // capture below. `.catch(undefined)` makes malformed codes drop rather
        // than 422 — a bad code must never fail the save it rides on.
        codes: z.array(z.string().trim().min(1).max(64)).max(24).optional().catch(undefined),
      }),
    )
    .min(1)
    .max(60),
  // Location scanned items are logged into (§7). Optional on the wire; the gated
  // RPC parks a miss in the org's Unassigned location.
  location_id: z.string().uuid().optional().nullable(),
});

/**
 * Bulk-insert inventory items from a parsed photo / batched UI flow.
 * Each item is matched against the org's canonical catalog. Unmatched items
 * are returned to the client for manual reconciliation; nothing is written
 * unless every item matched.
 *
 * Source label on the inventory rows is 'manual' — 'photo' is not a value in
 * the inventory_change_source_t enum; 'manual' is the closest semantic match
 * for a user-driven upload flow (as opposed to 'camera' which is reserved for
 * the automated RTSP camera worker).
 */
export async function POST(req: NextRequest) {
  try {
    const csrf = assertSameOrigin(req);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const locked = await requireUnlockedWorkspace();
    if (locked) return locked;

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    // `/api/inventory/bulk-*` gets the middleware upload tier, but this route is
    // JSON only. Enforce the ordinary 1 MB ceiling while streaming the body.
    const body = schema.parse(await readBoundedJson(req, BODY_LIMIT_DEFAULT));
    const supabase = await createClient();

    const canonicalList = await loadCanonicalCatalog(supabase, session.vertical);

    // PM-411: wordings a reviewer already mapped to a product. A name that
    // misses the catalog but hits an alias is a match, not a 422 — teach it
    // once in review and the scan add stops asking.
    const { data: aliasRows } = await supabase
      .from('org_item_aliases')
      .select('alias, canonical_item_id')
      .eq('organization_id', session.organizationId);
    const aliasByName = new Map(
      (aliasRows ?? []).map((a) => [a.alias.trim().toLowerCase(), a.canonical_item_id]),
    );
    const matched: {
      canonicalId: string;
      displayName: string;
      quantity: number;
      unit: string | null;
      codes: string[];
    }[] = [];
    const unmatched: { name: string; quantity: number }[] = [];

    for (const it of body.items) {
      const aliasCanonicalId = aliasByName.get(it.name.trim().toLowerCase());
      const aliasHit = aliasCanonicalId
        ? canonicalList.find((c) => c.id === aliasCanonicalId)
        : undefined;
      const m = aliasHit ?? matchCanonical(it.name, canonicalList);
      if (m) {
        // Keep the unit the user picked in the add flow; fall back to the
        // canonical's default so the row never displays a bare "units".
        const picked = it.unit?.trim();
        matched.push({
          canonicalId: m.id,
          displayName: m.canonical_name,
          quantity: it.quantity,
          unit: picked && picked.length > 0 ? picked : (m.unit_of_measure ?? null),
          codes: it.codes ?? [],
        });
      } else {
        unmatched.push({ name: it.name, quantity: it.quantity });
      }
    }

    if (unmatched.length > 0) {
      return fail(
        `Couldn't match ${unmatched.length} ${unmatched.length === 1 ? 'item' : 'items'} to your catalog. Edit the names to match items in your inventory dictionary.`,
        422,
      );
    }

    const ids = await Promise.all(
      matched.map(async (m) => {
        const id = await createInventoryItem(supabase, {
          canonicalItemId: m.canonicalId,
          displayName: m.displayName,
          initialQuantity: m.quantity,
          source: 'manual',
          locationId: body.location_id ?? null,
        });
        // create_inventory_item doesn't take a unit, so persist the chosen one
        // separately — otherwise the inventory grid falls back to "units".
        if (m.unit) {
          await updateInventoryMetadata(supabase, { itemId: id, unit: m.unit });
        }
        // Silently attach any codes the scan read to the resolved product
        // (PM-418). Append-only, conflict-skipping, and never throws — a
        // failed capture must never fail the save it rides on.
        if (m.codes.length > 0) {
          await captureScanIdentifiers(supabase, {
            canonicalItemId: m.canonicalId,
            codes: m.codes,
          });
        }
        return id;
      }),
    );
    // PM-432: freshly added items get recommended targets immediately (see
    // chat/confirm). Best-effort — seeding must never fail the add.
    try {
      await seedRecommendedPars(supabase, session.organizationId);
    } catch (err) {
      logger.warn('recommended par seeding after bulk add failed', {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    return ok({ inserted: ids.length, ids });
  } catch (err) {
    return fromError(err);
  }
}
