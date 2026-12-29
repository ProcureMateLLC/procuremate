import type { ItemToResearch, ResearchedOffer } from './compute';
import { confidenceFromMatch, runTavilyResearch } from './pipeline';
import type { AiMeter } from '@/lib/ai-credit/record';

export type ResearchFn = (item: ItemToResearch) => Promise<ResearchedOffer | null>;

// NOTE: these system prompts are sent WITHOUT cache_control. They run on the
// fast model (Haiku 4.5), whose minimum cacheable prefix is 4096 tokens; both
// QUERY_GEN_SYSTEM and EXTRACTION_SYSTEM are well under it, so a cache_control
// marker here never writes or reads a cache — it silently no-ops. The large
// per-item content (search-result page text) lives in the user turn anyway,
// so there is no reusable cacheable prefix to exploit.
const QUERY_GEN_SYSTEM = `You are a B2B procurement search specialist. Generate a single web search query to find the best-priced US commercial vendor for a specific inventory item.

Return only the search query string — no explanation, no preamble, nothing else.

<good_query_characteristics>
- When a UPC, GTIN, or model number identifier is provided, LEAD the query with it — identifiers land directly on exact product pages
- Includes the exact brand and product name
- Includes the size or unit (e.g. "1 gallon", "15 oz can", "case of 24")
- Targets commercial or B2B purchasing (add "commercial", "bulk", or "buy" where natural)
- Prefers terms that land on a specific product listing page with a visible price — not a category or search page
</good_query_characteristics>

<examples>
Product: Dawn Professional Dish Soap 1 Gal → dawn professional dish soap 1 gallon commercial price
Product: Nitrile Exam Gloves M → nitrile exam gloves medium box 100 commercial buy price
Product: Canned Black Beans, UPC 0001234567890 → 0001234567890 canned black beans 15 oz price
</examples>`;

const EXTRACTION_SYSTEM = `You are a procurement price extractor. Extract pricing from the search results provided — never from memory or training data.

<prime_directive>
Every price, URL, and product detail you return must come verbatim from the search result content.
Never use training data, memory, or estimates for any field.
If no search result contains a clear, readable price for this exact product on a product listing page, return [].
</prime_directive>

<only_the_exact_products_own_price>
Extract ONLY prices that are a listing's OWN price for the exact product and size requested.
NEVER take a price from any of these — they belong to a DIFFERENT product:
- "Related Items", "Frequently bought together", "Customers also viewed", "You may also like"
- a different size, count, color, or variant than requested (e.g. Large when Medium was asked)
- a price RANGE like "$14.50 – $15.80" (that spans multiple variants, not one product)
If you cannot point to a single, unambiguous price that is clearly THAT result's own price for
this product, omit that result. A wrong price is far worse than no price.
</only_the_exact_products_own_price>

<task>
For EACH search result that shows a clear price for the requested product, emit one entry.
Return ONLY a valid JSON array, no prose, no markdown (an empty array [] when nothing qualifies):
[{"vendorName":string,"vendorWebsite":string|null,"unitPrice":number,"packSize":number|null,"shipping":number,"taxesFees":number|null,"sourceUrl":string,"prevailingUnitPrice":number|null,"productName":string,"notes":string,"brandMatch":boolean,"sizeMatch":boolean,"variantMatch":boolean}]
</task>

<field_rules>
vendorName: Retailer name exactly as shown on the page.

unitPrice: Price for ONE individual unit (one can, bottle, roll, tablet, etc.) — NOT the case or pack total.
How to calculate:
- "$8.64 for a case of 12 cans" → unitPrice=0.72, packSize=12
- "$8.99 for a 40-pack of bottles" → unitPrice=0.22, packSize=40
- "$0.72/each" or "$0.72/can" → unitPrice=0.72, packSize=1
Never divide by weight (oz, lb, g) — only by count of individual sellable units.
If the per-unit price cannot be determined from what is shown, omit that result.

packSize: Number of individual units in one purchasable pack. Use 1 for single-unit listings.

shipping: 0 for free shipping. Otherwise copy the exact shipping cost shown on the page.

sourceUrl: The EXACT URL of the search result the price appears in. Do not modify or invent URLs.

productName: The exact brand + product name + size shown on that page (e.g. "Great Value Black Beans 15 oz"). Product name only — NO vendor name, NO prose, NO price.

notes: Write the product name and size from the page, then the per-unit price in "per [unit]" format.
Format: "[Product name and size] — $[unitPrice] per [unit noun]"
Examples: "Great Value Black Beans 15 oz — $0.88 per can"
          "Dawn Professional Dish Soap 1 gal — $12.49 per bottle"

prevailingUnitPrice: Only set if a second per-unit price (e.g. "regular price") is shown on the same page. Otherwise null.

brandMatch: true only if the listing's brand is the same as the requested product's brand. When the request names no brand (a generic item like "Nitrile Exam Gloves"), any brand qualifies — true.
sizeMatch: true only if the listing's size/count equals the requested size/count.
variantMatch: true only if the variant (color, scent, formulation, model) matches what was requested. When the request names no variant, true.
Judge each boolean strictly from the page text — when unsure, use false.
</field_rules>

<examples>
<example>
Result 1: "Great Value Black Beans, 15 oz Can — $0.88. Sold individually." Result 2: "Case of 12 cans — $8.64. $0.72 per can."
→ [{"vendorName":"Walmart","vendorWebsite":"walmart.com","unitPrice":0.88,"packSize":1,"shipping":0,"taxesFees":null,"sourceUrl":"https://www.walmart.com/ip/great-value-black-beans/10315983","prevailingUnitPrice":null,"productName":"Great Value Black Beans 15 oz","notes":"Great Value Black Beans 15 oz — $0.88 per can","brandMatch":true,"sizeMatch":true,"variantMatch":true},{"vendorName":"Bulkvana","vendorWebsite":"bulkvana.com","unitPrice":0.72,"packSize":12,"shipping":0,"taxesFees":null,"sourceUrl":"https://bulkvana.com/product/black-beans-3","prevailingUnitPrice":null,"productName":"S&W Black Beans 15 oz","notes":"S&W Black Beans 15 oz — $0.72 per can","brandMatch":false,"sizeMatch":true,"variantMatch":true}]
</example>
<example>
Search results show only a category page with no individual product prices.
→ []
</example>
</examples>`;

function buildQueryGenPrompt(item: ItemToResearch, searchHint?: string): string {
  const ids = item.identifiers.map((i) => `${i.type.toUpperCase()}: ${i.value}`).join(', ');
  return [
    `Product: ${item.displayName}`,
    item.brand?.trim() ? `Brand: ${item.brand.trim()}` : '',
    item.category ? `Category: ${item.category}` : '',
    ids ? `Identifiers: ${ids}` : '',
    item.currentUnitPrice != null ? `Our current unit price: $${item.currentUnitPrice}` : '',
    searchHint ? `Vendor/mode preference: ${searchHint}` : '',
    'Write a search query to find the cheapest US B2B vendor for this exact product.',
  ]
    .filter(Boolean)
    .join('\n');
}

const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/** Parse one extraction entry (already JSON-parsed) into an offer, or null. */
function parseOfferObject(raw: unknown): ResearchedOffer | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const vendorName = typeof o.vendorName === 'string' ? o.vendorName.trim() : '';
  if (!vendorName) return null;
  const unitPrice = num(o.unitPrice);
  if (unitPrice == null) return null;
  return {
    vendorName,
    vendorWebsite: typeof o.vendorWebsite === 'string' ? o.vendorWebsite : null,
    unitPrice,
    packSize: num(o.packSize),
    shipping: num(o.shipping),
    taxesFees: num(o.taxesFees),
    sourceUrl: typeof o.sourceUrl === 'string' ? o.sourceUrl : null,
    prevailingUnitPrice: num(o.prevailingUnitPrice),
    notes: typeof o.notes === 'string' ? o.notes : null,
    productName: typeof o.productName === 'string' && o.productName.trim() ? o.productName : null,
    matchConfidence: confidenceFromMatch(o),
  };
}

function parseOffer(text: string): ResearchedOffer | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end <= start) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  return parseOfferObject(raw);
}

/**
 * Parse a multi-candidate extraction response (JSON array, one entry per result
 * with a clear price). Malformed entries are dropped. A bare single object —
 * the legacy contract — still parses as an array of one.
 */
export function parseManyOffers(text: string): ResearchedOffer[] {
  const start = text.indexOf('[');
  const end = text.lastIndexOf(']');
  if (start !== -1 && end > start) {
    try {
      const raw: unknown = JSON.parse(text.slice(start, end + 1));
      if (Array.isArray(raw)) {
        return raw.map(parseOfferObject).filter((o): o is ResearchedOffer => o !== null);
      }
    } catch {
      // fall through to the single-object form
    }
  }
  const single = parseOffer(text);
  return single ? [single] : [];
}

/** Clean product name for the step-4 fallback query: the extractor's
 * productName when present, else the notes' leading segment (split on em-dash /
 * pipe ONLY — never '.', which truncates decimal sizes like "16.9 oz"). */
function coreNameFromOffer(offer: ResearchedOffer, item: ItemToResearch): string {
  if (offer.productName?.trim()) return offer.productName.trim();
  const fromNotes = offer.notes?.split(/[|—]/)[0]?.trim();
  return fromNotes?.length ? fromNotes : item.displayName;
}

export async function researchOfferWithClaude(
  item: ItemToResearch,
  meter: AiMeter,
  searchHint?: string,
  /** A user's edited search text from the per-product search bar — used verbatim. */
  queryOverride?: string,
): Promise<ResearchedOffer | null> {
  if (!process.env.ANTHROPIC_API_KEY) {
    throw new Error('ANTHROPIC_API_KEY not configured — price research unavailable');
  }
  return runTavilyResearch(
    item,
    searchHint,
    {
      queryGenSystem: QUERY_GEN_SYSTEM,
      extractionSystem: EXTRACTION_SYSTEM,
      buildQueryPrompt: buildQueryGenPrompt,
      parseMany: parseManyOffers,
      coreNameFor: (offer) => coreNameFromOffer(offer, item),
      userIdPrefix: 'web:buy-research',
      sizeMode: 'exact',
      meter,
    },
    queryOverride,
  );
}
