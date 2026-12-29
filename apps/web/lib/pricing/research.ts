import type Anthropic from '@anthropic-ai/sdk';
import { getAnthropic, PRIMARY_MODEL } from '@/lib/claude/client';
import { meterAiUsage, type AiMeter } from '@/lib/ai-credit/record';
import { costMicros } from '@/lib/ai-credit/pricing';

export interface PricingItem {
  displayName: string;
  category: string | null;
  identifiers: { type: string; value: string }[];
}

export interface PricingVendor {
  name: string;
  website: string | null;
}

export interface PricedOffer {
  unitPrice: number;
  packSize: number | null;
  /** null = not found; runner writes 0 to vendor_prices */
  shipping: number | null;
  taxesFees: number | null;
  sourceUrl: string | null;
  notes: string | null;
}

/**
 * One research call's answer, plus what the meter charged for it — the measured
 * cost a watched-store check records, so the estimate shown before anyone turns
 * watching on is never invented. Null cost = no call made, or an unpriced model.
 */
export interface ResearchResult {
  offer: PricedOffer | null;
  costMicros: number | null;
}

/** `signal` cuts the call off when the caller's time is up (the watched-stores stop). */
export type ResearchPriceFn = (
  item: PricingItem,
  vendor: PricingVendor,
  meter: AiMeter,
  signal?: AbortSignal,
) => Promise<ResearchResult>;

/**
 * Bounds one check at about 92 s (45 s plus one retry), so a hung web search
 * cannot run a 300 s sweep out of time on its own.
 */
const REQUEST_OPTIONS = { timeout: 45_000, maxRetries: 1 } as const;

const SYSTEM = [
  'You are a procurement price researcher.',
  'Given an item and a specific vendor, use web search to find the current price for that',
  'EXACT item from THAT specific vendor.',
  'Return ONLY a JSON object:',
  '{"unitPrice":number,"packSize":number|null,"shipping":number|null,',
  '"taxesFees":number|null,"sourceUrl":string|null,"notes":string|null}',
  'unitPrice is per unit in USD. shipping is per-order in USD.',
  'If you cannot find a price from this specific vendor, return {"unitPrice":0}.',
  'Never invent prices.',
].join(' ');

function buildPrompt(item: PricingItem, vendor: PricingVendor): string {
  const ids = item.identifiers.map((i) => `${i.type.toUpperCase()}: ${i.value}`).join(', ');
  return [
    `Item: ${item.displayName}`,
    item.category ? `Category: ${item.category}` : '',
    ids ? `Identifiers: ${ids}` : '',
    `Vendor: ${vendor.name}`,
    vendor.website ? `Website: ${vendor.website}` : '',
    'Find the current price for this item from this specific vendor.',
  ]
    .filter(Boolean)
    .join('\n');
}

export function parseOffer(text: string): PricedOffer | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  let raw: unknown;
  try {
    raw = JSON.parse(text.slice(start, end + 1));
  } catch {
    return null;
  }
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const posNum = (v: unknown): number | null =>
    typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : null;
  const unitPrice = posNum(o.unitPrice);
  if (!unitPrice) return null;
  return {
    unitPrice,
    packSize: typeof o.packSize === 'number' && o.packSize > 0 ? Math.round(o.packSize) : null,
    shipping: posNum(o.shipping),
    taxesFees: posNum(o.taxesFees),
    sourceUrl: typeof o.sourceUrl === 'string' ? o.sourceUrl : null,
    notes: typeof o.notes === 'string' ? o.notes : null,
  };
}

export async function researchPrice(
  item: PricingItem,
  vendor: PricingVendor,
  meter: AiMeter,
  signal?: AbortSignal,
): Promise<ResearchResult> {
  if (!vendor.name.trim()) return { offer: null, costMicros: null };
  const client = getAnthropic();
  const res = await client.messages.create(
    {
      model: PRIMARY_MODEL,
      max_tokens: 512,
      metadata: { user_id: 'web:pricing-research' },
      // No prompt caching: SYSTEM is ~100 tokens, far below the model's minimum
      // cacheable prefix (2048 for sonnet-4-6), so a cache_control marker here
      // never lands a write or read. Plain string.
      system: SYSTEM,
      messages: [{ role: 'user', content: buildPrompt(item, vendor) }],
      tools: [
        {
          type: 'web_search_20250305',
          name: 'web_search',
          max_uses: 3,
        } as unknown as Anthropic.Tool,
      ],
    },
    { ...REQUEST_OPTIONS, signal },
  );
  const model = res.model ?? PRIMARY_MODEL;
  await meterAiUsage(meter, model, 'research', res.usage);
  const text = res.content
    .filter((b): b is Anthropic.TextBlock => b.type === 'text')
    .map((b) => b.text)
    .join('\n');
  // The same function recordAiUsage bills with, so this is the charge itself.
  return { offer: parseOffer(text), costMicros: costMicros(model, res.usage) };
}
