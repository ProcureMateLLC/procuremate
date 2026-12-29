import { FAST_MODEL, PRIMARY_MODEL, getAnthropic } from '@/lib/claude/client';
import { meterAiUsage, type AiMeter } from '@/lib/ai-credit/record';
import { getVerticalConfig, type Vertical } from '@procuremate/shared-types';

export interface OrgProfile {
  vertical: Vertical;
  /** Human-readable location strings, e.g. ["Chicago, IL", "Evanston, IL"] */
  locations: string[];
  /** Categories or item types the org regularly buys, e.g. ["hygiene products", "canned food"] */
  what_they_buy: string[];
  /** e.g. "nonprofit", "small business", "independent" */
  org_type?: string | null;
  /** e.g. "501(c)(3)", "for-profit", "government" */
  tax_status?: string | null;
}

export interface DiscoveredVendor {
  name: string;
  website: string | null;
  tier: 1 | 2 | 3;
  reason: string;
  verify_before_ordering: boolean;
  estimated_lead_days: number | null;
  notes: string | null;
}

export interface VendorUniverseResult {
  tier1: DiscoveredVendor[];
  tier2: DiscoveredVendor[];
  tier3: DiscoveredVendor[];
  searchUsed: boolean;
  modelUsed: string;
}

/**
 * Runs a three-tier vendor discovery pass using Claude + web search.
 * All three tiers are discovered in a single Claude call; the prompt
 * instructs the model not to repeat Tier 1 vendors in Tier 2.
 *
 * Web search path uses Sonnet; no-search fallback uses Haiku.
 */
export async function discoverVendorUniverse(
  profile: OrgProfile,
  meter: AiMeter,
  { skipWebSearch = false }: { skipWebSearch?: boolean } = {},
): Promise<VendorUniverseResult> {
  const anthropic = getAnthropic();
  const cfg = getVerticalConfig(profile.vertical);

  if (!skipWebSearch)
    try {
      const response = await anthropic.messages.create(
        {
          model: PRIMARY_MODEL,
          max_tokens: 4096,
          metadata: { user_id: 'web:vendor-universe' },
          tools: [
            {
              type: 'web_search_20260209',
              name: 'web_search',
              max_uses: 5,
            } as unknown as never,
          ],
          messages: [{ role: 'user', content: buildCombinedPrompt(profile, cfg.displayName) }],
        },
        { timeout: 60_000 },
      );
      await meterAiUsage(meter, response.model ?? PRIMARY_MODEL, 'research', response.usage, {
        logExtra: { search: true },
      });

      const text = extractText(response.content);
      const { tier1, tier2, tier3 } = parseCombinedResult(text ?? '');
      return { tier1, tier2, tier3, searchUsed: true, modelUsed: PRIMARY_MODEL };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      if (!/web_search|tool|beta|400|404|timeout|timed.out|abort/i.test(message)) throw err;
    }

  // Fallback: no web search — Haiku estimates from training data.
  const response = await anthropic.messages.create({
    model: FAST_MODEL,
    max_tokens: 4096,
    metadata: { user_id: 'web:vendor-universe' },
    messages: [{ role: 'user', content: buildCombinedPromptNoSearch(profile, cfg.displayName) }],
  });
  await meterAiUsage(meter, response.model ?? FAST_MODEL, 'research', response.usage, {
    logExtra: { search: false },
  });

  const text = extractText(response.content);
  const { tier1, tier2, tier3 } = parseCombinedResult(text ?? '');
  return { tier1, tier2, tier3, searchUsed: false, modelUsed: FAST_MODEL };
}

// ---------------------------------------------------------------------------
// Prompts
// ---------------------------------------------------------------------------

const VENDOR_ITEM_SHAPE =
  '{ "name": "<vendor name>", "website": "<https://vendor.com or null>", "reason": "<1-2 sentences>", "estimated_lead_days": <integer or null>, "notes": "<optional>" }';

function profileContext(profile: OrgProfile, displayName: string): string {
  const lines = [
    `Industry: ${displayName}`,
    `Location(s): ${profile.locations.length ? profile.locations.join(', ') : 'United States'}`,
    `Regularly buys: ${profile.what_they_buy.join(', ')}`,
  ];
  if (profile.org_type) lines.push(`Org type: ${profile.org_type}`);
  if (profile.tax_status) lines.push(`Tax status: ${profile.tax_status}`);
  return lines.join('\n');
}

function buildCombinedPrompt(profile: OrgProfile, displayName: string): string {
  return `You are a procurement researcher. Follow every instruction below exactly — do not deviate.

<context>
Organization profile:
${profileContext(profile, displayName)}
</context>

<task>
Use web search to identify vendors for this ${displayName} organization across three tiers:

Tier 1 — national distributors (3–6): The obvious majors this org is almost certainly already buying from or should be. Verify each vendor's website is active.
Tier 2 — regional and specialist challengers (5–15): Regional distributors and category specialists for this org's locations and purchase categories.
Tier 3 — marketplaces and wildcards (3–5): Online channels (e.g. Amazon Business, Costco Business, Sam's Club Business). These require seller verification before ordering.
</task>

<rules>
- You MUST only include vendors with active, verifiable websites.
- Tier 2 MUST NOT repeat any vendor already in Tier 1.
- "reason" MUST explain fit for this specific org profile — not a generic description.
- You MUST skip any vendor you cannot verify is currently operating.
- You MUST return ONLY a valid JSON object — no preamble, no prose:
{
  "tier1": [${VENDOR_ITEM_SHAPE}],
  "tier2": [${VENDOR_ITEM_SHAPE}],
  "tier3": [${VENDOR_ITEM_SHAPE}]
}
</rules>`;
}

function buildCombinedPromptNoSearch(profile: OrgProfile, displayName: string): string {
  return `You are a procurement researcher. Follow every instruction below exactly — do not deviate.

<context>
Web search is unavailable — use your training knowledge to suggest vendors.
Organization profile:
${profileContext(profile, displayName)}
</context>

<task>
Return vendors across three tiers for this ${displayName} organization:
Tier 1 — national distributors (3–6): Major distributors this org should have accounts with.
Tier 2 — regional and specialist challengers (5–15): Regional distributors and category specialists.
Tier 3 — marketplaces and wildcards (3–5): Online channels like Amazon Business, Costco Business.
</task>

<rules>
- Tier 2 MUST NOT repeat any vendor already in Tier 1.
- You MUST note in each "notes" field that these are training-data estimates requiring website verification before ordering.
- You MUST return ONLY a valid JSON object — no preamble, no prose:
{
  "tier1": [${VENDOR_ITEM_SHAPE}],
  "tier2": [${VENDOR_ITEM_SHAPE}],
  "tier3": [${VENDOR_ITEM_SHAPE}]
}
</rules>`;
}

// ---------------------------------------------------------------------------
// Parsing
// ---------------------------------------------------------------------------

function parseCombinedResult(text: string): {
  tier1: DiscoveredVendor[];
  tier2: DiscoveredVendor[];

  tier3: DiscoveredVendor[];
} {
  const empty = {
    tier1: [] as DiscoveredVendor[],
    tier2: [] as DiscoveredVendor[],
    tier3: [] as DiscoveredVendor[],
  };
  const json = extractJsonObject(text);
  if (!json) return empty;
  try {
    const parsed = JSON.parse(json) as { tier1?: unknown; tier2?: unknown; tier3?: unknown };
    return {
      tier1: Array.isArray(parsed.tier1) ? parseVendorArray(parsed.tier1, 1) : [],
      tier2: Array.isArray(parsed.tier2) ? parseVendorArray(parsed.tier2, 2) : [],
      tier3: Array.isArray(parsed.tier3) ? parseVendorArray(parsed.tier3, 3) : [],
    };
  } catch {
    return empty;
  }
}

function parseVendorArray(arr: unknown[], tier: 1 | 2 | 3): DiscoveredVendor[] {
  const out: DiscoveredVendor[] = [];
  for (const raw of arr) {
    if (!raw || typeof raw !== 'object') continue;
    const r = raw as Record<string, unknown>;
    const name = typeof r.name === 'string' ? r.name.trim() : null;
    if (!name) continue;
    out.push({
      name,
      website: typeof r.website === 'string' && r.website !== 'null' ? r.website : null,
      tier,
      reason: typeof r.reason === 'string' ? r.reason.slice(0, 500) : '',
      verify_before_ordering: tier === 3,
      estimated_lead_days:
        typeof r.estimated_lead_days === 'number' &&
        Number.isFinite(r.estimated_lead_days) &&
        r.estimated_lead_days > 0
          ? Math.round(r.estimated_lead_days)
          : null,
      notes: typeof r.notes === 'string' ? r.notes.slice(0, 500) : null,
    });
  }
  return out;
}

interface ContentBlock {
  type: string;
  text?: string;
}

function extractText(content: ContentBlock[] | undefined | null): string | null {
  if (!content) return null;
  const textBlocks = content.filter((b): b is { type: 'text'; text: string } => b.type === 'text');
  if (textBlocks.length === 0) return null;
  return textBlocks[textBlocks.length - 1]!.text;
}

function extractJsonObject(text: string): string | null {
  const trimmed = text.trim();
  const fenceRe = /```(?:json)?\s*([\s\S]+?)\s*```/;
  const fenced = fenceRe.exec(trimmed);
  const candidate = fenced ? fenced[1]! : trimmed;
  try {
    JSON.parse(candidate);
    return candidate;
  } catch {
    const start = candidate.indexOf('{');
    const end = candidate.lastIndexOf('}');
    if (start < 0 || end <= start) return null;
    return candidate.slice(start, end + 1);
  }
}
