import type { ItemToResearch, ResearchedOffer } from './compute';
import { confidenceFromEquivalence, runTavilyResearch } from './pipeline';
import type { AiMeter } from '@/lib/ai-credit/record';

const MEDICAL_ADDENDUM =
  'This is a regulated medical or pharmaceutical item. Only suggest an equivalent ' +
  'if you are certain it shares the same active ingredients and the same controlled substance classification.';

// NOTE: these system prompts are sent WITHOUT cache_control. They run on the
// fast model (Haiku 4.5), whose minimum cacheable prefix is 4096 tokens; both
// QUERY_GEN_SYSTEM and EXTRACTION_SYSTEM are well under it, so a cache_control
// marker here never writes or reads a cache — it silently no-ops. The large
// per-item content (search-result page text) lives in the user turn anyway,
// so there is no reusable cacheable prefix to exploit.
const QUERY_GEN_SYSTEM = `You are a B2B procurement search specialist. Generate a single web search query to find a cheaper generic brand, alternate manufacturer, or comparable substitute for an inventory item.

Return only the search query string — no explanation, no preamble, nothing else.

<good_query_characteristics>
- Targets a cheaper alternative or generic substitute (not the same brand)
- Includes the product function or category
- Includes size or unit where relevant
- Looks for commercial or B2B pricing
- Prefers terms that land on a specific product listing page with a visible price — not a category or search page
</good_query_characteristics>

<examples>
Product: Dawn Professional Dish Soap 1 Gal → commercial dish soap 1 gallon generic brand cheap price
Product: Bounty Paper Towels → paper towels bulk commercial cheapest alternative brand
Product: Canned Black Beans → canned black beans generic brand commercial bulk price per can
</examples>`;

const EXTRACTION_SYSTEM = `You are a procurement equivalent-product extractor. Extract pricing from the search results provided — never from memory or training data.

<prime_directive>
Every price, URL, and product detail you return must come verbatim from the search result content.
Never use training data, memory, or estimates for any field.
If no search result contains a clear, readable price for a valid equivalent product on a product listing page, return [].
</prime_directive>

<only_the_selected_products_own_price>
Each price must be the listing's OWN price for the single equivalent product you selected, at a
comparable size/count to the original. NEVER take a price from "Related Items", "Frequently bought
together", "Customers also viewed", a different size/count/variant, or a price RANGE like
"$14.50 – $15.80". If no single unambiguous price for one comparable equivalent is shown in a
result, omit that result. A wrong price is far worse than no price.
</only_the_selected_products_own_price>

<task>
For EACH search result that shows a clear price for a valid cheaper equivalent (a generic brand,
alternate manufacturer, or comparable substitute that serves the same function), emit one entry.
Return ONLY a valid JSON array, no prose, no markdown (an empty array [] when nothing qualifies):
[{"vendorName":string,"vendorWebsite":string|null,"unitPrice":number,"packSize":number|null,"shipping":number,"taxesFees":number|null,"sourceUrl":string,"productName":string,"whatDiffers":string,"equivalentReason":string,"functionMatch":boolean,"comparableSize":boolean}]
</task>

<hard_limits>
Never suggest a substitute that changes: active ingredients, controlled substance classification, or core functional specs.
When in doubt about whether a substitute is safe, omit it.
</hard_limits>

<field_rules>
vendorName: Retailer name exactly as shown on the page.

unitPrice: Price for ONE individual unit (one can, bottle, roll, tablet, etc.) — NOT the case or pack total.
- "$8.99 for a 40-pack" → unitPrice=0.22, packSize=40
- "$0.72/each" or "$0.72/can" → unitPrice=0.72, packSize=1
Never divide by weight (oz, lb, g) — only by count of individual sellable units.
If the per-unit price cannot be determined from what is shown, omit that result.

packSize: Number of individual units in one purchasable pack. Use 1 for single-unit listings.

shipping: 0 for free shipping. Otherwise copy the exact shipping cost shown on the page.

sourceUrl: The EXACT URL of the search result the price appears in. Do not modify or invent URLs.

productName: The exact brand + product name + size of the equivalent you selected, as shown on the page (e.g. "Joy Professional Dish Soap 1 gal"). Product name only — NO vendor name, NO prose, NO price.

whatDiffers: One sentence naming the alternate product and how it differs from the original (brand name, scent, formulation).

equivalentReason: One sentence explaining why it serves the same function as the original.

functionMatch: true only if the substitute clearly serves the same function as the original.
comparableSize: true only if the substitute's size/count is comparable to the original's (not a drastically different pack scale).
Judge each boolean strictly from the page text — when unsure, use false.
</field_rules>

<examples>
<example>
Search result: "Joy Professional Dish Soap 1 gal — $8.47 per bottle. Free shipping over $49."
→ [{"vendorName":"Amazon","vendorWebsite":"amazon.com","unitPrice":8.47,"packSize":1,"shipping":0,"taxesFees":null,"sourceUrl":"https://www.amazon.com/dp/B001FB2CES","productName":"Joy Professional Dish Soap 1 gal","whatDiffers":"Joy Professional uses a lemon scent vs Dawn Professional original scent.","equivalentReason":"Both are professional-grade pot and pan dish detergents sold by the gallon.","functionMatch":true,"comparableSize":true}]
</example>
<example>
Search results show only a category page with no individual product prices.
→ []
</example>
</examples>`;

function isMedicalItem(item: ItemToResearch): boolean {
  return (
    item.identifiers.some((id) => id.type.toLowerCase() === 'ndc') ||
    ['pharmacy', 'medication', 'medical_supply', 'controlled_substance'].includes(
      (item.category ?? '').toLowerCase(),
    )
  );
}

function buildQueryGenPrompt(item: ItemToResearch, modeHint?: string): string {
  const ids = item.identifiers.map((i) => `${i.type.toUpperCase()}: ${i.value}`).join(', ');
  return [
    `Product: ${item.displayName}`,
    item.category ? `Category: ${item.category}` : '',
    ids ? `Identifiers: ${ids}` : '',
    item.currentUnitPrice != null ? `Current unit price: $${item.currentUnitPrice}` : '',
    isMedicalItem(item)
      ? 'IMPORTANT: Only suggest equivalents with identical active ingredients and controlled substance class.'
      : '',
    modeHint ? `Preference: ${modeHint}` : '',
    'Write a search query to find a cheaper equivalent or generic substitute.',
  ]
    .filter(Boolean)
    .join('\n');
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Parse one equivalent-extraction entry (already JSON-parsed) into an offer, or null. */
function parseEquivalentObject(raw: unknown): ResearchedOffer | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const vendorName = typeof o.vendorName === 'string' ? o.vendorName.trim() : '';
  if (!vendorName) return null;
  const unitPrice = num(o.unitPrice);
  if (!unitPrice || unitPrice <= 0) return null;
  const whatDiffers = typeof o.whatDiffers === 'string' ? o.whatDiffers : null;
  const equivalentReason = typeof o.equivalentReason === 'string' ? o.equivalentReason : null;
  if (!equivalentReason) return null;
  const notes = [whatDiffers, equivalentReason].filter(Boolean).join(' | ');
  const productName =
    typeof o.productName === 'string' && o.productName.trim() ? o.productName.trim() : null;
  return {
    vendorName,
    vendorWebsite: typeof o.vendorWebsite === 'string' ? o.vendorWebsite : null,
    unitPrice,
    packSize: num(o.packSize),
    shipping: num(o.shipping),
    taxesFees: num(o.taxesFees),
    sourceUrl: typeof o.sourceUrl === 'string' ? o.sourceUrl : null,
    notes,
    productName,
    matchConfidence: confidenceFromEquivalence(o),
  };
}

export function parseEquivalentOffer(text: string): ResearchedOffer | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  return parseEquivalentObject(raw);
}

/**
 * Parse a multi-candidate equivalent extraction (JSON array, one entry per
 * result with a valid equivalent + clear price). Malformed entries are dropped.
 * A bare single object — the legacy contract — still parses as an array of one.
 */
export function parseManyEquivalentOffers(text: string): ResearchedOffer[] {
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start !== -1 && end > start) {
    try {
      const raw: unknown = JSON.parse(text.slice(start, end + 1));
      if (Array.isArray(raw)) {
        return raw.map(parseEquivalentObject).filter((o): o is ResearchedOffer => o !== null);
      }
    } catch {
      // fall through to the single-object form
    }
  }
  const single = parseEquivalentOffer(text);
  return single ? [single] : [];
}

export async function researchEquivalentWithClaude(
  item: ItemToResearch,
  meter: AiMeter,
  modeHint?: string,
): Promise<ResearchedOffer | null> {
  if (!process.env.ANTHROPIC_API_KEY) return null;
  const extractionSystem = isMedicalItem(item)
    ? `${EXTRACTION_SYSTEM} ${MEDICAL_ADDENDUM}`
    : EXTRACTION_SYSTEM;
  return runTavilyResearch(item, modeHint, {
    queryGenSystem: QUERY_GEN_SYSTEM,
    extractionSystem,
    buildQueryPrompt: buildQueryGenPrompt,
    meter,
    parseMany: parseManyEquivalentOffers,
    // Use the clean product name the extractor identified — never the prose
    // whatDiffers/equivalentReason notes, which make for garbage search queries.
    coreNameFor: (offer) => offer.productName?.trim() ?? item.displayName,
    userIdPrefix: 'web:buy-equivalent',
    sizeMode: 'equivalent',
  });
}
