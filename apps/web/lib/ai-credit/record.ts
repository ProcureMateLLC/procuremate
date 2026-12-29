import 'server-only';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { logger } from '@/lib/logger';
import { costMicros, type TokenUsage } from './pricing';

type ServiceClient = SupabaseClient<Database>;

/** Which subsystem spent the credit. Surfaced as the spend breakdown on
 *  /settings/ai-usage, so an admin can see where their $10 went. */
export type AiCallKind = 'chat' | 'invoice' | 'vision' | 'research' | 'onboarding';

/** Providers allowed for new usage writes. Historical ledger rows are retained. */
export type AiProvider = 'anthropic' | 'openai' | 'zinc' | 'gemini';

/**
 * Metering context threaded into low-level helpers that hold the token usage
 * but not the org — invoice OCR, camera detection, price research, vendor
 * classification. Extends the `meter` idiom that already existed in
 * lib/buy-agent/verdict-reason.ts.
 *
 * It is REQUIRED, not optional, everywhere it is threaded — with exactly one
 * documented exception, `lib/onboarding/agent.ts`, which runs before the caller
 * has an org. An optional meter is precisely the defect this feature exists to
 * fix: it lets a call site quietly skip metering and nobody notices for months.
 *
 * Note the guarantee's real bound: a required meter proves the meter is PLUMBED,
 * not that it was CALLED. A new branch that hits Claude and forgets
 * meterAiUsage still compiles.
 */
export interface AiMeter {
  orgId: string;
  sb?: ServiceClient;
}

export interface RecordAiUsageArgs {
  orgId: string;
  /** The model the provider ACTUALLY returned, not the constant the call site
   *  used — VISION_MODEL is env-overridable and would otherwise mis-price. */
  model: string;
  kind: AiCallKind;
  usage: TokenUsage | undefined;
  provider?: AiProvider;
  /** Reuse an existing service-role client instead of building a second. */
  sb?: ServiceClient;
  /** Extra fields for the structured log only; never persisted. */
  logExtra?: Record<string, unknown>;
  /**
   * Pre-computed cost, for a provider billed per CALL rather than per token.
   *
   * Token-billed providers omit this and the cost is derived from `usage`.
   * Zinc's Product API price arrives here already resolved.
   * `null` means "priced provider, price not configured" and is
   * treated exactly like an unpriced model: counted, cost left NULL, logged at
   * ERROR. Omitting the field is different from passing null — omitting means
   * "derive it from tokens".
   */
  costMicros?: number | null;
}

/**
 * Record one LLM call against an org's AI credit meter.
 *
 * This is the SINGLE writer seam for AI usage. It replaces the two parallel
 * systems that preceded it — `recordAiCall` (wrote a DB row with no tokens) and
 * `logLlmUsage` (had the tokens but only ever wrote them to stdout, behind an
 * env flag that is off in production). Between them the token columns on
 * `ai_call_log` sat NULL from the day they were added.
 *
 * Best-effort and non-throwing BY CONTRACT: a metering hiccup must never break
 * the AI operation that triggered it. Callers `await` it so the write lands
 * before a serverless function freezes, but it never rejects.
 */
export async function recordAiUsage(args: RecordAiUsageArgs): Promise<void> {
  const { orgId, model, kind, usage, provider = 'anthropic', sb, logExtra } = args;

  // A per-call provider resolves its own price; everyone else derives it from
  // tokens. `'costMicros' in args` rather than a truthiness check, so an
  // explicit null still means "this provider is per-call and unpriced" instead
  // of falling back to a token calculation that would return null anyway for
  // the wrong reason.
  const cost = 'costMicros' in args ? (args.costMicros ?? null) : costMicros(model, usage);
  if (cost === null) {
    // ERROR, not warn: a NULL cost is skipped by sum(), so an unpriced model is not
    // merely under-reported — it never draws down credit and can never be
    // gated. That is unlimited free AI on that model until a price is added.
    logger.error('ai usage has NO PRICE for model — this spend is ungated', {
      subsystem: 'web:ai-credit',
      orgId,
      model,
      kind,
      provider,
    });
  }

  logger.info('llm usage', {
    subsystem: 'web:llm-usage',
    callSite: kind,
    model,
    provider,
    input_tokens: usage?.input_tokens ?? 0,
    output_tokens: usage?.output_tokens ?? 0,
    cache_read_input_tokens: usage?.cache_read_input_tokens ?? 0,
    cache_creation_input_tokens: usage?.cache_creation_input_tokens ?? 0,
    cost_micros: cost,
    ...logExtra,
  });

  try {
    const client = sb ?? createServiceRoleClient();
    const { error } = await client.rpc('record_ai_spend', {
      p_org: orgId,
      p_model: model,
      p_provider: provider,
      p_kind: kind,
      p_input_tokens: usage?.input_tokens ?? 0,
      p_output_tokens: usage?.output_tokens ?? 0,
      p_cache_read_tokens: usage?.cache_read_input_tokens ?? 0,
      p_cache_write_tokens: usage?.cache_creation_input_tokens ?? 0,
      // Omitted entirely when the model has no configured price: the DB
      // parameter defaults to NULL, so "we don't know what this cost" is
      // expressed by absence rather than by a zero that would under-report.
      ...(cost === null ? {} : { p_cost_micros: cost }),
    });
    if (error) {
      // ERROR: an unrecorded call is spend the org is never charged for and
      // the gate can never see. Sustained failure = unlimited free AI.
      logger.error('record_ai_spend failed — spend not metered', {
        subsystem: 'web:ai-credit',
        orgId,
        model,
        kind,
        error: error.message,
      });
    }
  } catch (e) {
    logger.error('record_ai_spend threw — spend not metered', {
      subsystem: 'web:ai-credit',
      orgId,
      model,
      kind,
      error: e instanceof Error ? e.message : String(e),
    });
  }
}

/** Record against a threaded {@link AiMeter}. Convenience wrapper so helpers
 *  don't each have to spread the meter fields by hand. */
export function meterAiUsage(
  meter: AiMeter,
  model: string,
  kind: AiCallKind,
  usage: TokenUsage | undefined,
  opts?: { provider?: AiProvider; logExtra?: Record<string, unknown> },
): Promise<void> {
  return recordAiUsage({
    orgId: meter.orgId,
    sb: meter.sb,
    model,
    kind,
    usage,
    provider: opts?.provider,
    logExtra: opts?.logExtra,
  });
}
