/**
 * Per-model LLM pricing, in integer micro-dollars.
 *
 * MONEY IS ALWAYS AN INTEGER HERE. One micro-dollar is $0.000001. Cents cannot
 * be the unit — a single Haiku call costs a small fraction of a cent, so cents
 * would round every call to zero. Floats are banned: binary rounding is what
 * turned `toCents(34.995)` into 3499, and the same class of bug here mis-bills
 * every AI call in the product.
 *
 * Rates are keyed on the model string the provider ACTUALLY returned, not on
 * the constant the call site thought it used — `VISION_MODEL` defaults to
 * `PRIMARY_MODEL` but is env-overridable to Opus, so keying on the constant
 * would bill Opus vision calls at Sonnet rates.
 */

import { getEnv } from '@/lib/env';

/** Token counts as reported by either provider. All optional; both providers
 *  omit fields they don't populate, and `openai-stream.ts` already normalizes
 *  OpenAI's `prompt_tokens`/`completion_tokens` into this shape. */
export interface TokenUsage {
  input_tokens?: number | null;
  output_tokens?: number | null;
  cache_read_input_tokens?: number | null;
  cache_creation_input_tokens?: number | null;
}

/**
 * Micro-dollars per MILLION tokens, per token class.
 *
 * Stored absolutely rather than as a discount multiplier off input, because the
 * multiplier is not constant across providers: Anthropic cache reads are 0.1x
 * input, OpenAI's gpt-4o cached input is 0.5x while the 5.6 line is 0.1x. A
 * single multiplier would be wrong for at least one provider.
 */
export interface ModelPrice {
  /** Fresh (uncached) input tokens. */
  inputPerMTok: number;
  /** Generated output tokens. */
  outputPerMTok: number;
  /** Tokens served from a warm cache. */
  cachedInputPerMTok: number;
  /** Tokens written to the cache. Anthropic bills 1.25x input at the 5-minute
   *  TTL; OpenAI's caching is automatic and free to write, hence 0. */
  cacheWritePerMTok: number;
}

const USD = 1_000_000; // micro-dollars in one dollar

export const MODEL_PRICES: Readonly<Record<string, ModelPrice>> = {
  // --- Anthropic. Cache read 0.1x input, cache write 1.25x input. ---
  'claude-opus-4-8': {
    inputPerMTok: 5 * USD,
    outputPerMTok: 25 * USD,
    cachedInputPerMTok: USD / 2,
    cacheWritePerMTok: 6_250_000,
  },
  // Standard rate, not the $2/$10 intro that lapses 2026-08-31 — the meter
  // shouldn't silently under-bill from September on.
  'claude-sonnet-5': {
    inputPerMTok: 3 * USD,
    outputPerMTok: 15 * USD,
    cachedInputPerMTok: 300_000,
    cacheWritePerMTok: 3_750_000,
  },
  'claude-sonnet-4-6': {
    inputPerMTok: 3 * USD,
    outputPerMTok: 15 * USD,
    cachedInputPerMTok: 300_000,
    cacheWritePerMTok: 3_750_000,
  },
  'claude-haiku-4-5': {
    inputPerMTok: 1 * USD,
    outputPerMTok: 5 * USD,
    cachedInputPerMTok: 100_000,
    cacheWritePerMTok: 1_250_000,
  },
  // --- OpenAI (the Argus fallback provider). No separate cache-write charge. ---
  'gpt-4o': {
    inputPerMTok: 2_500_000,
    outputPerMTok: 10 * USD,
    cachedInputPerMTok: 1_250_000,
    cacheWritePerMTok: 0,
  },
  'gpt-4o-mini': {
    inputPerMTok: 150_000,
    outputPerMTok: 600_000,
    cachedInputPerMTok: 75_000,
    cacheWritePerMTok: 0,
  },
  'gpt-5.6-sol': {
    inputPerMTok: 5 * USD,
    outputPerMTok: 30 * USD,
    cachedInputPerMTok: 500_000,
    cacheWritePerMTok: 0,
  },
  'gpt-5.6-terra': {
    inputPerMTok: 2 * USD,
    outputPerMTok: 12 * USD,
    cachedInputPerMTok: 200_000,
    cacheWritePerMTok: 0,
  },
  'gpt-5.6-luna': {
    inputPerMTok: 200_000,
    outputPerMTok: 1_200_000,
    cachedInputPerMTok: 20_000,
    cacheWritePerMTok: 0,
  },
};

/** Anthropic dated aliases (`-20251001`) and OpenAI dated snapshots
 *  (`-2024-08-06`) price identically to their bare alias. */
const ANTHROPIC_DATE_SUFFIX = /-\d{8}$/;
const OPENAI_DATE_SUFFIX = /-\d{4}-\d{2}-\d{2}$/;

export function normalizeModelId(model: string | null | undefined): string {
  // Never throws. This runs on the metering path, whose contract is that a
  // telemetry problem can never break the AI operation that triggered it — so a
  // null/undefined model degrades to an empty id that matches no price entry,
  // rather than crashing.
  if (typeof model !== 'string') return '';
  // Google's OpenAI-compatible endpoint may name a model by its `models/`
  // resource name, which prices identically to the bare id.
  return model
    .trim()
    .toLowerCase()
    .replace(/^models\//, '')
    .replace(OPENAI_DATE_SUFFIX, '')
    .replace(ANTHROPIC_DATE_SUFFIX, '');
}

export function isPricedModel(model: string | null | undefined): boolean {
  return normalizeModelId(model) in MODEL_PRICES;
}

/** Non-negative integer token count; anything else contributes nothing. A
 *  negative count must never credit the org. */
function tokens(n: number | null | undefined): number {
  return typeof n === 'number' && Number.isFinite(n) && n > 0 ? n : 0;
}

/**
 * Cost of one LLM call in micro-dollars, or `null` when the model has no
 * configured price.
 *
 * Null is deliberate and load-bearing: billing an unpriced model at $0 is how a
 * meter silently under-reports forever. Callers record the token counts, leave
 * `cost_micros` NULL, and log at ERROR (not warn): a NULL cost is skipped by
 * sum(), so an unpriced model can never draw down credit or be gated — unlimited
 * free AI, an error-level condition. See record.ts.
 *
 * Rounding is to the nearest micro-dollar per call — at most 0.5 micro-dollars
 * ($0.0000005) of error per call, which is immaterial against a $10 allowance.
 */
export function costMicros(
  model: string | null | undefined,
  usage: TokenUsage | undefined,
): number | null {
  const price = MODEL_PRICES[normalizeModelId(model)] ?? envModelPrice(model);
  if (!price) return null;
  // No usage block at all means the provider told us nothing — that is an
  // UNKNOWN cost, not a zero one, and recording zero would under-report exactly
  // the way an unpriced model does. An explicit `{}` with no token fields is
  // genuinely zero and still returns 0 below.
  if (!usage) return null;

  const micros =
    tokens(usage.input_tokens) * price.inputPerMTok +
    tokens(usage.output_tokens) * price.outputPerMTok +
    tokens(usage.cache_read_input_tokens) * price.cachedInputPerMTok +
    tokens(usage.cache_creation_input_tokens) * price.cacheWritePerMTok;

  return Math.round(micros / 1_000_000);
}

/**
 * A price supplied by the environment for a model this table does not list.
 *
 * Gemini reads camera clips (`CAMERA_RECOGNITION_MODEL`) and Google's list
 * price is not pinned here: `GEMINI_PRICE_INPUT_MICROS_PER_MTOK` and
 * `GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK` carry it; unless both are finite and positive the
 * call is counted with a NULL cost and logged at ERROR, exactly like any other
 * unpriced model. Cache tiers are billed as fresh input (Gemini reports none
 * through the OpenAI-compatible endpoint).
 */
function envModelPrice(model: string | null | undefined): ModelPrice | undefined {
  if (!normalizeModelId(model).startsWith('gemini')) return undefined;
  const env = getEnv();
  const input = env.GEMINI_PRICE_INPUT_MICROS_PER_MTOK;
  const output = env.GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK;
  if (
    input === undefined ||
    output === undefined ||
    !Number.isFinite(input) ||
    !Number.isFinite(output) ||
    input <= 0 ||
    output <= 0
  )
    return undefined;
  return {
    inputPerMTok: input,
    outputPerMTok: output,
    cachedInputPerMTok: input,
    cacheWritePerMTok: 0,
  };
}

/**
 * Zinc's Product API is billed per successful call at its published price
 * ($0.01). `ZINC_PRODUCT_COST_PER_CALL_MICROS` overrides it if Zinc reprices.
 */
export function zincProductCallCostMicros(): number {
  return getEnv().ZINC_PRODUCT_COST_PER_CALL_MICROS;
}
