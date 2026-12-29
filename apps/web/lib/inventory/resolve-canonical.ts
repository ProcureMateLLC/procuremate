import type { SupabaseClient } from '@supabase/supabase-js';
import { loadCanonicalCatalog } from './canonical-catalog-load';
import { matchCanonical, type CanonicalItem } from './match-canonical';
import { normalizeProductName } from './normalize-product-name';
import { findSimilarCanonical } from './similar-product';

/** Title-case a free-text name for a tidy canonical_name. */
function titleCase(s: string): string {
  return s
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .map((w) => (w.length > 0 ? w[0]!.toUpperCase() + w.slice(1) : w))
    .join(' ');
}

export interface CanonicalRedirect {
  from_canonical_item_id: string;
  to_canonical_item_id: string;
}

export interface OrgItemAlias {
  alias: string;
  canonical_item_id: string;
}

/** The canonical row for an alias target that isn't in the prefetched list
 *  (e.g. a product outside this vertical's catalog slice). Null on a missing
 *  row — the caller falls through to normal matching. */
async function fetchCanonicalById(
  sb: SupabaseClient,
  id: string,
): Promise<ResolvedCanonical | null> {
  const { data } = await sb
    .from('canonical_items')
    .select('id, canonical_name, category, unit_of_measure')
    .eq('id', id)
    .maybeSingle();
  if (!data) return null;
  return {
    id: data.id,
    displayName: data.canonical_name,
    category: data.category,
    unit: data.unit_of_measure,
  };
}

/**
 * PM-411: a wording a reviewer already mapped to a product (org_item_aliases,
 * written by camera-review approval) resolves scans and adds directly to that
 * product — teach it once, and neither surface ever creates a duplicate
 * canonical for it again. Checked against the raw input and the normalized
 * name, case-insensitively, matching the table's unique lower(alias) key.
 * Prefetched `aliases` are compared in memory (the batch pattern); otherwise
 * one indexed query per candidate wording. A lookup failure resolves to null —
 * the regular matching below still runs.
 */
async function aliasCanonicalId(
  sb: SupabaseClient,
  candidates: string[],
  orgId?: string,
  aliases?: OrgItemAlias[],
): Promise<string | null> {
  const wanted = [...new Set(candidates.map((c) => c.trim().toLowerCase()).filter(Boolean))];
  if (wanted.length === 0) return null;
  if (aliases) {
    for (const w of wanted) {
      const hit = aliases.find((a) => a.alias.trim().toLowerCase() === w);
      if (hit) return hit.canonical_item_id;
    }
    return null;
  }
  if (!orgId) return null;
  try {
    for (const w of wanted) {
      // % and _ escaped so a scanned name can't act as a pattern.
      const pattern = w.replace(/[\\%_]/g, (c) => `\\${c}`);
      const { data, error } = await sb
        .from('org_item_aliases')
        .select('canonical_item_id')
        .eq('organization_id', orgId)
        .ilike('alias', pattern);
      if (error) return null;
      const ids = [...new Set((data ?? []).map((r) => r.canonical_item_id as string))];
      if (ids.length === 1) return ids[0]!;
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * PM-253: a user merge may have redirected this org's use of a canonical to a
 * survivor. Applied AFTER name resolution so every route to the merged-away
 * canonical (exact name, alt_names, the similar-product fold) lands on the
 * survivor. RLS scopes the lookup to the caller's org. A dangling redirect
 * (target row missing) falls back to the original resolution — never fail an
 * add over bookkeeping.
 *
 * Pass a pre-fetched `redirects` list to check it in memory instead of
 * querying `canonical_redirects` per call (mirrors the `canonicals` prefetch
 * below) — the batch caller in `/api/chat/confirm` fetches the org's
 * redirects once and threads them through the resolve loop.
 */
async function followRedirect(
  sb: SupabaseClient,
  resolved: ResolvedCanonical,
  canonicals: CanonicalItem[],
  redirects?: CanonicalRedirect[],
): Promise<ResolvedCanonical> {
  let targetId: string | undefined;
  if (redirects) {
    targetId = redirects.find(
      (r) => r.from_canonical_item_id === resolved.id,
    )?.to_canonical_item_id;
  } else {
    const { data } = await sb
      .from('canonical_redirects')
      .select('to_canonical_item_id')
      .eq('from_canonical_item_id', resolved.id)
      .maybeSingle();
    targetId = data?.to_canonical_item_id;
  }
  if (!targetId) return resolved;

  const inList = canonicals.find((c) => c.id === targetId);
  if (inList) {
    return {
      id: inList.id,
      displayName: inList.canonical_name,
      category: inList.category,
      unit: inList.unit_of_measure,
    };
  }
  const { data: row } = await sb
    .from('canonical_items')
    .select('id, canonical_name, category, unit_of_measure')
    .eq('id', targetId)
    .maybeSingle();
  if (!row) return resolved;
  return {
    id: row.id,
    displayName: row.canonical_name,
    category: row.category,
    unit: row.unit_of_measure,
  };
}

/**
 * Resolve a free-text item name to a canonical_item_id, creating a canonical on
 * a miss so inventory adds NEVER fail on an incomplete catalog. This is the
 * shared "hard-limit #4" strategy used by BOTH the manual single-item add
 * (`/api/inventory`) and the natural-language / photo batch add
 * (`/api/chat/confirm`): match the name against the vertical catalog, and if
 * nothing matches, insert a new canonical from the user's own input.
 *
 * The catalog read uses the caller's (user-scoped) client; the create uses the
 * service-role client through an atomic exact-name recheck because the shared
 * catalog may have changed since the earlier read (including a camera add).
 *
 * Pass a pre-fetched `canonicals` list when resolving many names in one request
 * to avoid refetching the catalog per item; pass a pre-fetched `redirects`
 * list the same way to skip the per-item `canonical_redirects` lookup (see
 * `followRedirect` above).
 */
export interface ResolvedCanonical {
  id: string;
  displayName: string;
  /** The canonical's category — drives auto-assignment on the stocked item. */
  category: string | null;
  /** The canonical's unit of measure — a fallback when the user gave no unit. */
  unit: string | null;
}

interface ResolveCanonicalArgs {
  vertical: string;
  displayName: string;
  category?: string | null;
  unit?: string | null;
  canonicals?: CanonicalItem[];
  redirects?: CanonicalRedirect[];
  /** Org id enabling the learned-alias tier (PM-411); omit to skip it. */
  orgId?: string;
  /** Pre-fetched org_item_aliases rows for batch callers. */
  aliases?: OrgItemAlias[];
}

export async function resolveOrCreateCanonical(
  sb: SupabaseClient,
  service: SupabaseClient,
  args: ResolveCanonicalArgs,
): Promise<ResolvedCanonical> {
  return resolveCanonical(sb, service, args, true);
}

async function resolveCanonical(
  sb: SupabaseClient,
  service: SupabaseClient,
  args: ResolveCanonicalArgs,
  mayRefreshCatalog: boolean,
): Promise<ResolvedCanonical> {
  // PM-412: settle phrasing drift ("box of 100" / "100 ct" / "Size M" / hedged
  // "X or Y" names) BEFORE any matching, so eleven spellings of the same glove
  // land on one canonical. The existing exact + fuzzy matching below is
  // unchanged — the normalizer only rewrites the name it operates on.
  const displayName = normalizeProductName(args.displayName);

  const canonicals = args.canonicals ?? (await loadCanonicalCatalog(sb, args.vertical));

  // Learned aliases outrank everything: a reviewer explicitly said "this
  // wording IS that product", so neither exact-name nor fuzzy matching gets a
  // chance to disagree with them.
  const aliasId = await aliasCanonicalId(
    sb,
    [args.displayName, displayName],
    args.orgId,
    args.aliases,
  );
  if (aliasId) {
    const inList = canonicals.find((c) => c.id === aliasId);
    const target = inList
      ? {
          id: inList.id,
          displayName: inList.canonical_name,
          category: inList.category,
          unit: inList.unit_of_measure,
        }
      : await fetchCanonicalById(sb, aliasId);
    if (target) return followRedirect(sb, target, canonicals, args.redirects);
  }

  // On a match, return the canonical's tidy name so the same item always
  // displays consistently regardless of how the user typed it, plus its
  // curated category/unit so the stocked item inherits them.
  const match = matchCanonical(displayName, canonicals);
  if (match) {
    return followRedirect(
      sb,
      {
        id: match.id,
        displayName: match.canonical_name,
        category: match.category,
        unit: match.unit_of_measure,
      },
      canonicals,
      args.redirects,
    );
  }

  // No exact match — fold obvious near-duplicates (a typo, a stray space, the
  // same name re-typed) onto the product the user already has, so re-adding
  // "Mountain Dew" lands on the existing row instead of a second one. Guarded so
  // it never merges clearly-distinct items (see similar-product.ts).
  const similar = findSimilarCanonical(displayName, canonicals);
  if (similar) {
    return followRedirect(
      sb,
      {
        id: similar.id,
        displayName: similar.canonical_name,
        category: similar.category,
        unit: similar.unit_of_measure,
      },
      canonicals,
      args.redirects,
    );
  }

  // Cap lengths defensively — this writes to the shared canonical catalog from
  // free-text user input, so don't let an oversized name through. The
  // normalized name is already Title Case with size/count in the fixed slot;
  // the RAW input is kept as an alt_name so the exact phrasing the scan
  // produced keeps matching this canonical on future adds.
  const name = (displayName || titleCase(args.displayName)).slice(0, 120);
  const altName = args.displayName.trim().toLowerCase().slice(0, 120);
  const category = args.category ?? 'other';
  const unit = args.unit ?? 'each';
  const { data: created, error } = await service
    .rpc('resolve_exact_canonical_product', {
      p_name: name,
      p_alt_name: altName,
      p_vertical: args.vertical,
      p_category: category,
      p_unit: unit,
      p_expected_catalog: canonicals.map((item) => ({
        id: item.id,
        canonical_name: item.canonical_name,
        alt_names: item.alt_names,
        category: item.category,
        unit_of_measure: item.unit_of_measure,
      })),
    })
    .single<CanonicalItem>();
  if (error?.code === 'PT409' && mayRefreshCatalog) {
    // A normal HTTP conflict reaches us; PostgREST retries SQLSTATE 40001
    // internally with the same stale arguments, so it cannot be used here.
    // A new or renamed product may match our existing normalization/fuzzy rules.
    // Reload under the caller's permissions, then re-run those same rules once.
    const fresh = await loadCanonicalCatalog(sb, args.vertical);
    canonicals.splice(0, canonicals.length, ...fresh);
    return resolveCanonical(sb, service, { ...args, canonicals }, false);
  }
  if (error || !created) {
    throw new Error(
      error?.code === 'PT409'
        ? 'The product list changed while adding this item — please try again.'
        : 'Could not register that item — try a different name.',
    );
  }

  // Register the resolved canonical in the working list so a batch that
  // resolves the SAME new name twice (e.g. two "Mountain Dew" rows in one
  // /api/chat/confirm submit) matches this row on the second pass instead of
  // creating a second canonical — which would strand the product in two stock
  // rows that never merge. Callers pass their catalog by reference, so this
  // propagates across the loop; single-item callers get a harmless local push.
  canonicals.push({
    id: created.id,
    canonical_name: created.canonical_name,
    alt_names: created.alt_names,
    category: created.category,
    unit_of_measure: created.unit_of_measure,
  });

  return followRedirect(
    sb,
    {
      id: created.id,
      displayName: created.canonical_name,
      category: created.category,
      unit: created.unit_of_measure,
    },
    canonicals,
    args.redirects,
  );
}
