import { getSession } from '@/lib/auth/session';
import { createClient } from '@/lib/supabase/server';
import { fail, fromError, ok } from '@/lib/api/respond';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { parConfigFor } from '@/lib/par/coefficients';
import { facilityTypeIdFor } from '@/lib/par/seed-pars-load';
import { findGaps, needsTopUp, type GapSuggestion } from '@/lib/onboarding/gaps';
import { hasAiCredit } from '@/lib/ai-credit/gate';
import { getAnthropic, FAST_MODEL } from '@/lib/claude/client';
import { recordAiUsage } from '@/lib/ai-credit/record';
import { parseItemsJson } from '@/lib/claude/parse-items-json';
import { logger } from '@/lib/logger';

export const dynamic = 'force-dynamic';

/**
 * "Commonly stocked, not found" for the onboarding gap chips.
 *
 * The coefficient library answers first, so a chip the operator taps already has
 * a coefficient and picks up a target level from the same table. Claude only
 * tops up when the library came back thin, and its suggestions are advisory —
 * they carry no coefficient, so they get a target level later through the
 * existing "Set target levels" path.
 */
export async function GET() {
  try {
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);

    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const supabase = await createClient();

    const { data: org, error: orgErr } = await supabase
      .from('organizations')
      .select('vertical, vertical_subtype')
      .eq('id', session.organizationId)
      .maybeSingle();
    if (orgErr) throw new Error(orgErr.message);
    if (!org) return fail('Organization not found', 404);

    const { data: rows, error: itemsErr } = await supabase
      .from('inventory_items')
      .select('display_name')
      .eq('organization_id', session.organizationId)
      .is('removed_at', null);
    if (itemsErr) throw new Error(itemsErr.message);

    const captured = (rows ?? []).map((r) => r.display_name ?? '');
    const facilityTypeId = facilityTypeIdFor(org.vertical_subtype ?? null, org.vertical ?? null);
    const config = parConfigFor(facilityTypeId) ?? parConfigFor('other')!;

    const gaps: GapSuggestion[] = findGaps(config.coefficients, captured);

    if (needsTopUp(gaps) && (await hasAiCredit(session.organizationId))) {
      try {
        // High-volume, cheap, and structurally trivial — FAST_MODEL, per the tiering
        // in lib/claude/client.ts. Mirrors the call shape in lib/vision/shelf-parse.ts.
        const response = await getAnthropic().messages.create({
          model: FAST_MODEL,
          max_tokens: 512,
          metadata: { user_id: session.userId },
          messages: [
            {
              role: 'user',
              content: [
                {
                  type: 'text',
                  text: [
                    `A ${org.vertical_subtype ?? facilityTypeId} tracks these supplies:`,
                    captured.join(', ') || '(nothing yet)',
                    'List up to 6 more everyday consumable supplies a facility like this',
                    'normally keeps on hand and that are missing from that list.',
                    'Return JSON only: {"items":[{"name":"..."}]} — short product names.',
                  ].join('\n'),
                },
              ],
            },
          ],
        });
        await recordAiUsage({
          orgId: session.organizationId,
          model: response.model,
          kind: 'onboarding',
          usage: response.usage,
        });

        const block = response.content.find((b) => b.type === 'text');
        const suggested = block?.type === 'text' ? parseItemsJson(block.text).items : [];

        // The model does not see our matching rules, so re-run the same diff over
        // its suggestions rather than trusting them to be genuinely missing.
        const extra = findGaps(
          suggested.map((item) => ({ itemKey: item.name, itemName: item.name })),
          [...captured, ...gaps.map((g) => g.itemName)],
        ).map((g) => ({ itemKey: null, itemName: g.itemName, source: 'ai' as const }));

        gaps.push(...extra);
      } catch (err) {
        // A thin gap list is a worse screen, never a broken one.
        logger.warn('onboarding gap top-up failed', {
          orgId: session.organizationId,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }

    return ok({ gaps });
  } catch (err) {
    return fromError(err);
  }
}
