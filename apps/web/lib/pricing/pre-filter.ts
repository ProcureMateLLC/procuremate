// apps/web/lib/pricing/pre-filter.ts
import type Anthropic from '@anthropic-ai/sdk';
import { getAnthropic, FAST_MODEL } from '@/lib/claude/client';
import { meterAiUsage, type AiMeter } from '@/lib/ai-credit/record';

export interface PreFilterItem {
  displayName: string;
  category: string | null;
  identifiers: { type: string; value: string }[];
}

export interface PreFilterVendor {
  name: string;
  website: string | null;
  notes: string | null;
}

export interface PreFilterResult {
  likely: boolean;
  reason: string;
}

export function parsePreFilterResponse(text: string): PreFilterResult {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) {
    return { likely: true, reason: 'parse failed — defaulting to likely' };
  }
  try {
    const parsed = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
    return {
      likely: parsed.likely !== false,
      reason: typeof parsed.reason === 'string' ? parsed.reason : '',
    };
  } catch {
    return { likely: true, reason: 'parse failed — defaulting to likely' };
  }
}

export async function prefilterPair(
  item: PreFilterItem,
  vendor: PreFilterVendor,
  meter: AiMeter,
): Promise<PreFilterResult> {
  try {
    const anthropic = getAnthropic();
    const ids = item.identifiers.map((i) => `${i.type.toUpperCase()}: ${i.value}`).join(', ');
    const prompt = [
      `Item: ${item.displayName}`,
      item.category ? `Category: ${item.category}` : '',
      ids ? `Identifiers: ${ids}` : '',
      `Vendor: ${vendor.name}`,
      vendor.website ? `Website: ${vendor.website}` : '',
      vendor.notes ? `Notes: ${vendor.notes}` : '',
      '\nDoes this vendor plausibly sell this item? Return JSON only: {"likely": true/false, "reason": "one sentence"}',
    ]
      .filter(Boolean)
      .join('\n');

    // Cheap binary gate — runs once per (item, vendor) pair in the sweep, so it
    // uses the fast model. The expensive web-search research call downstream is
    // the one that needs the stronger model.
    const response = await anthropic.messages.create({
      model: FAST_MODEL,
      max_tokens: 256,
      metadata: { user_id: 'web:pricing-prefilter' },
      // Recall-biased: this gate only exists to skip obviously-wrong pairs and
      // save a downstream web-search call. On the fast model the costlier error
      // is dropping a real match (the savings engine never sees it), so bias
      // toward "likely": answer false ONLY when the vendor clearly does not sell
      // this product category at all; when uncertain, answer true.
      system:
        'You are a procurement classifier. Given an item and a vendor, decide if the vendor plausibly carries that item. Bias toward inclusion: answer {"likely": false} ONLY when the vendor clearly does not sell this category of product at all; if there is any reasonable chance they carry it, or you are unsure, answer {"likely": true}. Return only valid JSON.',
      messages: [{ role: 'user', content: prompt }],
    });
    await meterAiUsage(meter, response.model ?? FAST_MODEL, 'research', response.usage);

    const text = response.content
      .filter((b): b is Anthropic.TextBlock => b.type === 'text')
      .map((b) => b.text)
      .join('');

    return parsePreFilterResponse(text);
  } catch {
    return { likely: true, reason: 'error — defaulting to likely' };
  }
}
