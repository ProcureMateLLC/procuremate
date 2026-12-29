/**
 * Verdict layer — reason string (spec 04 §4.2, "Reason string").
 *
 * The verdict and every number are decided deterministically elsewhere. The model
 * is called here ONCE, only to render those structured inputs as a single
 * human-readable sentence, which is cached on the recommendation
 * (verdict_computed_at). When no API key is configured (tests, local, CI) or the
 * call fails, a deterministic template is used instead — the card always has a
 * reason, and a model never decides anything load-bearing.
 */
import type { PriceContext, Verdict } from '@procuremate/shared-types';
import { FAST_MODEL, getAnthropic } from '@/lib/claude/client';
import { meterAiUsage, type AiMeter } from '@/lib/ai-credit/record';
import { logger } from '@/lib/logger';
import type { VerdictResult } from './verdict';

export interface VerdictReasonInput {
  verdict: Verdict;
  rule: VerdictResult['rule'];
  itemName: string;
  daysUntilStockout: number | null;
  fastestVendorLeadDays: number | null;
  estAnnualSavings: number | null;
  priceContext: PriceContext | null;
  suggestedVendor: string | null;
}

const pctText = (delta: number): string => `${Math.abs(Math.round(delta * 100))}%`;

/**
 * Deterministic one-line reason. Pure — always available, used as the fallback
 * and as the seed the model rephrases. Never invents numbers.
 */
export function composeVerdictReason(input: VerdictReasonInput): string {
  const { priceContext: pc } = input;
  // Name the actual baseline — an invoice-fallback baseline is NOT a 90-day
  // average, and the cached reason must match the price pill's claim.
  const baseline =
    pc?.baseline_source === 'invoice_fallback' ? 'what you last paid' : 'your 90-day average';
  const priceClause = pc
    ? pc.delta_pct < 0
      ? `${pctText(pc.delta_pct)} below ${baseline}`
      : pc.delta_pct > 0
        ? `${pctText(pc.delta_pct)} above ${baseline}`
        : `in line with ${baseline}`
    : null;

  const days = input.daysUntilStockout;
  const lead = input.fastestVendorLeadDays;
  const savings =
    input.estAnnualSavings && input.estAnnualSavings > 0
      ? `~$${Math.round(input.estAnnualSavings).toLocaleString()}/yr`
      : null;

  switch (input.rule) {
    case 'conflict_frozen':
      return 'Count is in conflict — resolve the discrepancy before ordering.';
    case 'vision_flag':
      return 'A low-confidence camera detection is unresolved — review the count first.';
    case 'no_pricing':
      return 'No vendor with valid pricing yet — needs manual sourcing.';
    case 'cannot_deliver':
      return days != null
        ? `Runs out in ${days} day${days === 1 ? '' : 's'} — no vendor can deliver in time. Review options.`
        : 'No vendor can deliver before stockout — review options.';
    case 'buy_now': {
      const lede =
        days != null
          ? `Runs out in ${days} day${days === 1 ? '' : 's'}`
          : 'Stock is critically low';
      const tail =
        lead != null ? `, ${input.suggestedVendor ?? 'the supplier'} delivers in ~${lead}d` : '';
      return `${lede}${tail}. Buy now${priceClause ? ` — ${priceClause}.` : '.'}`;
    }
    case 'substitute':
      return `Exact item isn't the best value — an approved equivalent${savings ? ` saves ${savings}` : ''}${priceClause ? ` (${priceClause})` : ''}.`;
    case 'buy_soon_threshold':
      return `At your target level${priceClause ? ` and ${priceClause}` : ''}. Buy soon${savings ? ` — ${savings}` : ''}.`;
    case 'buy_soon_opportunistic':
      return `Well stocked, but the price is good right now${priceClause ? ` (${priceClause})` : ''}${savings ? ` — ${savings}` : ''}.`;
    case 'wait':
    default:
      return priceClause
        ? `Stocked and ${priceClause} — no need to buy yet.`
        : 'Stocked and stable — no need to buy yet.';
  }
}

/**
 * Render the reason via the cheap model, falling back to the deterministic
 * template on any failure or when no API key is set. Tagged with subsystem
 * metadata for spend attribution (project Anthropic spend controls). When
 * `meter` is provided, a successful model call is recorded against the org's
 * monthly AI-usage meter (`ai_call_log`) — fallbacks cost nothing and are
 * not recorded.
 */
export async function generateVerdictReason(
  input: VerdictReasonInput,
  meter: AiMeter,
): Promise<string> {
  const deterministic = composeVerdictReason(input);
  if (!process.env.ANTHROPIC_API_KEY) return deterministic;

  try {
    const anthropic = getAnthropic();
    const response = await anthropic.messages.create({
      model: FAST_MODEL,
      max_tokens: 120,
      metadata: { user_id: 'web:verdict-reason' },
      messages: [
        {
          role: 'user',
          content:
            'Rewrite this procurement recommendation as ONE plain, confident sentence for a busy ' +
            'operations manager. Keep every number and fact EXACTLY as given — do not add, drop, or ' +
            'change any figure. No preamble, no quotes, max ~22 words.\n\n' +
            `Verdict: ${input.verdict}\n` +
            `Draft: ${deterministic}`,
        },
      ],
    });
    await meterAiUsage(meter, response.model ?? FAST_MODEL, 'research', response.usage);

    const text = response.content
      .map((b) => (b.type === 'text' ? b.text : ''))
      .join('')
      .trim();

    return text.length > 0 ? text.replace(/^["']|["']$/g, '') : deterministic;
  } catch (err) {
    logger.warn('verdict-reason generation failed; using deterministic fallback', {
      error: err instanceof Error ? err.message : String(err),
    });
    return deterministic;
  }
}
