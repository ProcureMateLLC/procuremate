import { afterEach, describe, it, expect, vi } from 'vitest';
import {
  costMicros,
  normalizeModelId,
  isPricedModel,
  MODEL_PRICES,
  zincProductCallCostMicros,
} from '../pricing';

// The per-call providers read their price from the validated env; the rest of
// this file is pure arithmetic and never touches it.
const { envMock } = vi.hoisted(() => {
  const envMock: Record<string, number | undefined> = {};
  return { envMock };
});
vi.mock('@/lib/env', () => ({ getEnv: () => envMock }));

describe('normalizeModelId', () => {
  it('strips the Anthropic date suffix', () => {
    // FAST_MODEL ships as 'claude-haiku-4-5-20251001' — the dated form is what
    // the API echoes back, and it must price the same as the alias.
    expect(normalizeModelId('claude-haiku-4-5-20251001')).toBe('claude-haiku-4-5');
    expect(normalizeModelId('claude-opus-4-5-20251101')).toBe('claude-opus-4-5');
  });

  it('strips the OpenAI dated-snapshot suffix', () => {
    expect(normalizeModelId('gpt-4o-2024-08-06')).toBe('gpt-4o');
    expect(normalizeModelId('gpt-4o-mini-2024-07-18')).toBe('gpt-4o-mini');
  });

  it('leaves an already-bare id alone', () => {
    expect(normalizeModelId('claude-sonnet-4-6')).toBe('claude-sonnet-4-6');
    expect(normalizeModelId('gpt-4o')).toBe('gpt-4o');
  });

  it('lowercases and trims', () => {
    expect(normalizeModelId('  Claude-Sonnet-4-6 ')).toBe('claude-sonnet-4-6');
  });
});

describe('costMicros', () => {
  it('prices input and output at the model rate', () => {
    // Sonnet 4.6: $3/MTok in, $15/MTok out.
    // 1000 in  -> 1000 * $3  / 1e6 = $0.003   = 3_000 micro-dollars
    // 500 out  ->  500 * $15 / 1e6 = $0.0075  = 7_500 micro-dollars
    expect(costMicros('claude-sonnet-4-6', { input_tokens: 1000, output_tokens: 500 })).toBe(
      10_500,
    );
  });

  it('prices Opus above Sonnet above Haiku for identical usage', () => {
    const usage = { input_tokens: 10_000, output_tokens: 10_000 };
    const opus = costMicros('claude-opus-4-8', usage)!;
    const sonnet = costMicros('claude-sonnet-4-6', usage)!;
    const haiku = costMicros('claude-haiku-4-5', usage)!;
    expect(opus).toBeGreaterThan(sonnet);
    expect(sonnet).toBeGreaterThan(haiku);
  });

  it('prices Anthropic cache reads at one tenth of fresh input', () => {
    const fresh = costMicros('claude-sonnet-4-6', { input_tokens: 100_000 })!;
    const cached = costMicros('claude-sonnet-4-6', { cache_read_input_tokens: 100_000 })!;
    expect(cached * 10).toBe(fresh);
  });

  it('prices Anthropic cache writes at 1.25x fresh input', () => {
    const fresh = costMicros('claude-sonnet-4-6', { input_tokens: 100_000 })!;
    const written = costMicros('claude-sonnet-4-6', { cache_creation_input_tokens: 100_000 })!;
    expect(written).toBe(fresh * 1.25);
  });

  it('prices OpenAI models, whose cached-input discount differs from Anthropic', () => {
    // gpt-4o cached input is $1.25 vs $2.50 fresh -> 0.5x, NOT Anthropic's 0.1x.
    // This is exactly why rates are stored absolutely rather than as a multiplier.
    const fresh = costMicros('gpt-4o', { input_tokens: 1_000_000 })!;
    const cached = costMicros('gpt-4o', { cache_read_input_tokens: 1_000_000 })!;
    expect(fresh).toBe(2_500_000);
    expect(cached).toBe(1_250_000);
    expect(cached * 2).toBe(fresh);
  });

  it('prices the cheapest OpenAI tier', () => {
    // gpt-4o-mini: $0.15/MTok in, $0.60/MTok out.
    expect(costMicros('gpt-4o-mini', { input_tokens: 1_000_000 })).toBe(150_000);
    expect(costMicros('gpt-4o-mini', { output_tokens: 1_000_000 })).toBe(600_000);
  });

  it('sums every token class in one call', () => {
    const cost = costMicros('claude-haiku-4-5', {
      input_tokens: 1_000_000,
      output_tokens: 1_000_000,
      cache_read_input_tokens: 1_000_000,
      cache_creation_input_tokens: 1_000_000,
    })!;
    // $1.00 + $5.00 + $0.10 + $1.25 = $7.35
    expect(cost).toBe(7_350_000);
  });

  it('never throws when the provider omits the model id', () => {
    // The metering path's contract is that it can never break the AI operation
    // that triggered it. A response with no `model` must degrade to unpriced.
    expect(costMicros(undefined, { input_tokens: 1000 })).toBeNull();
    expect(costMicros(null, { input_tokens: 1000 })).toBeNull();
    expect(normalizeModelId(undefined)).toBe('');
    expect(isPricedModel(undefined)).toBe(false);
  });

  it('returns null for an unknown model rather than billing zero', () => {
    // Billing an unpriced model at $0 is how a meter silently under-reports
    // forever. Null forces the caller to record tokens and warn instead.
    expect(costMicros('some-model-we-have-never-seen', { input_tokens: 1000 })).toBeNull();
    expect(costMicros('', { input_tokens: 1000 })).toBeNull();
  });

  it('distinguishes "no usage reported" from "zero tokens used"', () => {
    // No usage block at all = the provider told us nothing = UNKNOWN cost.
    // Recording 0 there under-reports exactly the way an unpriced model does.
    expect(costMicros('claude-sonnet-4-6', undefined)).toBeNull();
    // An explicit usage object with no tokens is genuinely zero.
    expect(costMicros('claude-sonnet-4-6', {})).toBe(0);
    expect(costMicros('claude-sonnet-4-6', { input_tokens: null, output_tokens: null })).toBe(0);
  });

  it('ignores negative token counts rather than crediting the org', () => {
    expect(costMicros('claude-sonnet-4-6', { input_tokens: -1000, output_tokens: 500 })).toBe(
      7_500,
    );
  });

  it('always returns a non-negative integer', () => {
    for (const model of Object.keys(MODEL_PRICES)) {
      for (const tokens of [1, 7, 13, 999, 1_000_001]) {
        const cost = costMicros(model, {
          input_tokens: tokens,
          output_tokens: tokens,
          cache_read_input_tokens: tokens,
          cache_creation_input_tokens: tokens,
        })!;
        expect(Number.isInteger(cost)).toBe(true);
        expect(cost).toBeGreaterThanOrEqual(0);
      }
    }
  });
});

describe('isPricedModel', () => {
  it('recognizes every configured model, dated or bare', () => {
    expect(isPricedModel('claude-sonnet-4-6')).toBe(true);
    expect(isPricedModel('claude-sonnet-5')).toBe(true);
    expect(isPricedModel('claude-haiku-4-5-20251001')).toBe(true);
    expect(isPricedModel('gpt-4o')).toBe(true);
  });

  it('rejects an unconfigured model', () => {
    expect(isPricedModel('gpt-9-imaginary')).toBe(false);
  });
});

describe('MODEL_PRICES', () => {
  it('stores every rate as a non-negative integer of micro-dollars per MTok', () => {
    // Float rates would reintroduce the toCents(34.995) -> 3499 class of bug
    // on every single AI call.
    for (const [model, price] of Object.entries(MODEL_PRICES)) {
      for (const [field, rate] of Object.entries(price)) {
        expect(Number.isInteger(rate), `${model}.${field} must be an integer`).toBe(true);
        expect(rate).toBeGreaterThanOrEqual(0);
      }
    }
  });

  it('covers both providers', () => {
    const models = Object.keys(MODEL_PRICES);
    expect(models.some((m) => m.startsWith('claude-'))).toBe(true);
    expect(models.some((m) => m.startsWith('gpt-'))).toBe(true);
  });
});

/**
 * Published per-million-token rates in DOLLARS, written out independently of
 * MODEL_PRICES. The point is to cross-check the constant against the rate card,
 * so a transposed digit fails here instead of silently mis-billing forever.
 *
 * Anthropic: cache read 0.1x input, cache write 1.25x input.
 * OpenAI: cached input is its own published figure (0.5x on gpt-4o, 0.1x on the
 * 5.6 line — which is exactly why rates are stored absolutely), and there is no
 * separate cache-write charge.
 */
const PUBLISHED_USD_PER_MTOK: Record<
  string,
  { input: number; output: number; cachedInput: number; cacheWrite: number }
> = {
  'claude-opus-4-8': { input: 5.0, output: 25.0, cachedInput: 0.5, cacheWrite: 6.25 },
  'claude-sonnet-5': { input: 3.0, output: 15.0, cachedInput: 0.3, cacheWrite: 3.75 },
  'claude-sonnet-4-6': { input: 3.0, output: 15.0, cachedInput: 0.3, cacheWrite: 3.75 },
  'claude-haiku-4-5': { input: 1.0, output: 5.0, cachedInput: 0.1, cacheWrite: 1.25 },
  'gpt-4o': { input: 2.5, output: 10.0, cachedInput: 1.25, cacheWrite: 0 },
  'gpt-4o-mini': { input: 0.15, output: 0.6, cachedInput: 0.075, cacheWrite: 0 },
  'gpt-5.6-sol': { input: 5.0, output: 30.0, cachedInput: 0.5, cacheWrite: 0 },
  'gpt-5.6-terra': { input: 2.0, output: 12.0, cachedInput: 0.2, cacheWrite: 0 },
  'gpt-5.6-luna': { input: 0.2, output: 1.2, cachedInput: 0.02, cacheWrite: 0 },
};

const MICROS_PER_USD = 1_000_000;

describe('MODEL_PRICES matches the published rate card', () => {
  it('covers exactly the models in the table — no additions or removals slip through', () => {
    expect(Object.keys(MODEL_PRICES).sort()).toEqual(Object.keys(PUBLISHED_USD_PER_MTOK).sort());
  });

  // One million tokens of a single class makes the assertion read as the
  // published dollar figure directly.
  for (const [model, rates] of Object.entries(PUBLISHED_USD_PER_MTOK)) {
    it(`prices ${model} at the published rate for every token class`, () => {
      expect(costMicros(model, { input_tokens: 1_000_000 })).toBe(rates.input * MICROS_PER_USD);
      expect(costMicros(model, { output_tokens: 1_000_000 })).toBe(rates.output * MICROS_PER_USD);
      expect(costMicros(model, { cache_read_input_tokens: 1_000_000 })).toBe(
        rates.cachedInput * MICROS_PER_USD,
      );
      expect(costMicros(model, { cache_creation_input_tokens: 1_000_000 })).toBe(
        rates.cacheWrite * MICROS_PER_USD,
      );
    });
  }
});

describe('costMicros rounding', () => {
  it('rounds to nearest, not toward zero', () => {
    // gpt-4o-mini input is $0.15/MTok, so 4 tokens = 0.6 micro-dollars.
    // Math.round -> 1; floor/trunc -> 0. Every other fixture uses exact
    // multiples of 1e6, so nothing else in the suite can tell them apart.
    expect(costMicros('gpt-4o-mini', { input_tokens: 4 })).toBe(1);
  });

  it('rounds the SUM once, not each token class separately', () => {
    // input 4 tokens = 0.6, output 1 token = 0.6. Summed then rounded -> 1.
    // Rounded per class then summed would be 1 + 1 = 2.
    expect(costMicros('gpt-4o-mini', { input_tokens: 4, output_tokens: 1 })).toBe(1);
  });

  it('does not round a sub-half total up', () => {
    // 2 input tokens = 0.3 micro-dollars -> 0.
    expect(costMicros('gpt-4o-mini', { input_tokens: 2 })).toBe(0);
  });
});

describe('per-call provider prices', () => {
  it('prices a Zinc product call at the configured micros (the env defaults to the published cent)', () => {
    envMock.ZINC_PRODUCT_COST_PER_CALL_MICROS = 10_000;
    expect(zincProductCallCostMicros()).toBe(10_000);
    envMock.ZINC_PRODUCT_COST_PER_CALL_MICROS = 12_500;
    expect(zincProductCallCostMicros()).toBe(12_500);
  });
});

describe('costMicros — env-priced Gemini (cloud camera recognition)', () => {
  afterEach(() => {
    delete envMock.GEMINI_PRICE_INPUT_MICROS_PER_MTOK;
    delete envMock.GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK;
  });

  it.each([0, -1, Number.NaN, Number.POSITIVE_INFINITY])(
    'treats either price of %s as unpriced, never free',
    (invalidPrice) => {
      for (const [input, output] of [
        [invalidPrice, 2_500_000],
        [300_000, invalidPrice],
        [invalidPrice, invalidPrice],
      ]) {
        envMock.GEMINI_PRICE_INPUT_MICROS_PER_MTOK = input;
        envMock.GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK = output;
        expect(
          costMicros('gemini-3.8-flash', { input_tokens: 1000, output_tokens: 100 }),
        ).toBeNull();
        expect(
          costMicros('models/gemini-3.8-flash', { input_tokens: 1000, output_tokens: 100 }),
        ).toBeNull();
        // No tokens must not turn an invalid price into a known zero-cost read.
        expect(costMicros('gemini-3.8-flash', { input_tokens: 0, output_tokens: 0 })).toBeNull();
      }
    },
  );
  it('normalizes a Google resource name after trimming and lowercasing', () => {
    expect(normalizeModelId('Models/Gemini-3.8-Flash')).toBe('gemini-3.8-flash');
    expect(normalizeModelId('  Models/Gemini-3.8-Flash  ')).toBe('gemini-3.8-flash');
  });

  it('strips only one leading resource-name prefix', () => {
    expect(normalizeModelId('models/models/gemini-3.8-flash')).toBe('models/gemini-3.8-flash');
    expect(normalizeModelId('publisher/models/gemini-3.8-flash')).toBe(
      'publisher/models/gemini-3.8-flash',
    );
  });

  it('is unpriced until both Gemini rates are configured', () => {
    delete envMock.GEMINI_PRICE_INPUT_MICROS_PER_MTOK;
    delete envMock.GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK;
    expect(costMicros('gemini-3.8-flash', { input_tokens: 1000, output_tokens: 100 })).toBeNull();
    envMock.GEMINI_PRICE_INPUT_MICROS_PER_MTOK = 300_000;
    expect(costMicros('gemini-3.8-flash', { input_tokens: 1000, output_tokens: 100 })).toBeNull();
  });

  it.each(['gemini-3.8-flash-001', 'models/gemini-3.8-flash-001'])(
    'prices %s from the environment once both rates are set',
    (model) => {
      envMock.GEMINI_PRICE_INPUT_MICROS_PER_MTOK = 300_000; // $0.30 / MTok
      envMock.GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK = 2_500_000; // $2.50 / MTok
      // 10_000 in -> 3_000 micro-dollars; 1_000 out -> 2_500 micro-dollars.
      expect(costMicros(model, { input_tokens: 10_000, output_tokens: 1_000 })).toBe(5_500);
      // Only Gemini models read these rates; an unknown Claude id stays unpriced.
      expect(costMicros('claude-unknown-9', { input_tokens: 10_000 })).toBeNull();
      expect(isPricedModel('claude-unknown-9')).toBe(false);
      expect(isPricedModel('claude-haiku-4-5-20251001')).toBe(true);
      expect(isPricedModel('gpt-4o-2024-08-06')).toBe(true);
      delete envMock.GEMINI_PRICE_INPUT_MICROS_PER_MTOK;
      delete envMock.GEMINI_PRICE_OUTPUT_MICROS_PER_MTOK;
    },
  );
});
