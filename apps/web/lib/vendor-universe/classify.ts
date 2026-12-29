import { FAST_MODEL, getAnthropic } from '@/lib/claude/client';
import { meterAiUsage, type AiMeter } from '@/lib/ai-credit/record';
import type { Vertical } from '@procuremate/shared-types';
import { getVerticalConfig } from '@procuremate/shared-types';

export interface VendorClassification {
  tier: 1 | 2 | 3;
  verify_before_ordering: boolean;
  /**
   * False when the vendor is not a real merchant storefront at all — a blog,
   * newsletter, course platform, or hacked/spam page masquerading as a store.
   * The engine purges cached prices and recs from such vendors and the buy
   * board never shows them. Defaults to true on ambiguity: wrongly hiding a
   * real vendor is worse than one extra sweep showing a junk price.
   */
  is_retailer: boolean;
}

/**
 * Batch-classify vendor names into tiers in a single Claude call.
 * Called by the find-prices engine when it creates new vendor rows so they
 * get the same tier metadata as vendors found by the research agent.
 *
 * Tier meaning:
 *   1 — established national distributor, high trust
 *   2 — regional/specialist supplier, moderate trust
 *   3 — marketplace/spot-buy channel, always verify before ordering
 *
 * Returns a map of lowercase vendor name → classification. Missing entries
 * (parse failures) default to tier 3 + verify.
 */
export async function classifyVendors(
  vendors: { name: string; website: string | null }[],
  vertical: Vertical,
  meter: AiMeter,
): Promise<Map<string, VendorClassification>> {
  const fallback = new Map<string, VendorClassification>(
    vendors.map((v) => [
      v.name.toLowerCase(),
      { tier: 3, verify_before_ordering: true, is_retailer: true },
    ]),
  );
  if (vendors.length === 0) return fallback;

  const displayName = getVerticalConfig(vertical).displayName;
  const vendorList = vendors
    .map((v) => `- ${v.name}${v.website ? ` (${v.website})` : ''}`)
    .join('\n');

  const prompt = `You are a procurement classification engine. Classify each supplier for a ${displayName} organization.

Vendors to classify:
${vendorList}

Tier definitions:
- Tier 1: Established national distributor or industry co-op — procurement managers know these names immediately, reliable pricing and availability.
- Tier 2: Regional distributor, category specialist, or industry-specific supplier — solid but less universal, may require account setup.
- Tier 3: Consumer marketplace, online retailer, or wildcard channel — spot-buy only, always verify pricing and seller before ordering.

Return JSON only, no preamble:
{
  "vendors": [
    { "name": "<exact name>", "tier": 1 | 2 | 3, "verify_before_ordering": true | false, "is_retailer": true | false }
  ]
}

Rules:
- tier 3 always gets verify_before_ordering: true
- tier 1 and 2 get verify_before_ordering: false unless the vendor is obscure or unverifiable
- is_retailer: false ONLY when the vendor is clearly not a merchant that sells physical goods at all — a blog, newsletter, media site, course/learning platform, or a non-commerce domain with spam product pages (e.g. a "products/..." page on a newsletter's site). Real stores of any size or trust level — including marketplaces and obscure web shops — are is_retailer: true. When unsure, use true.
- include every vendor in the list`;

  try {
    const anthropic = getAnthropic();
    const response = await anthropic.messages.create({
      model: FAST_MODEL,
      max_tokens: 1024,
      metadata: { user_id: 'web:vendor-classify' },
      messages: [{ role: 'user', content: prompt }],
    });
    await meterAiUsage(meter, response.model ?? FAST_MODEL, 'research', response.usage);

    const text = response.content
      .map((b) => ('text' in b && typeof b.text === 'string' ? b.text : ''))
      .join('');

    const json = extractJson(text);
    if (!json) return fallback;

    const parsed = JSON.parse(json) as { vendors?: unknown };
    if (!Array.isArray(parsed.vendors)) return fallback;

    const result = new Map<string, VendorClassification>(
      vendors.map((v) => [
        v.name.toLowerCase(),
        { tier: 3, verify_before_ordering: true, is_retailer: true },
      ]),
    );
    for (const row of parsed.vendors) {
      if (!row || typeof row !== 'object') continue;
      const r = row as Record<string, unknown>;
      if (typeof r.name !== 'string' || typeof r.tier !== 'number') continue;
      const tier = r.tier;
      if (tier !== 1 && tier !== 2 && tier !== 3) continue;
      result.set(r.name.toLowerCase(), {
        tier,
        verify_before_ordering: r.verify_before_ordering === true || tier === 3,
        // Only an explicit false flags a non-retailer; ambiguity never purges.
        is_retailer: r.is_retailer !== false,
      });
    }
    return result;
  } catch {
    return fallback;
  }
}

function extractJson(text: string): string | null {
  const fenced = /```(?:json)?\s*([\s\S]+?)\s*```/.exec(text.trim());
  const candidate = fenced ? fenced[1]! : text.trim();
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
