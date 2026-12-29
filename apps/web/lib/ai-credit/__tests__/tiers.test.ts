import { describe, it, expect } from 'vitest';
import { AI_MODEL_TIERS, isAiModelTier, coerceTier, TIER_COPY } from '../tiers';
import { modelsForTier } from '../tier-models';
import { PRIMARY_MODEL, ESCALATION_MODEL, FAST_MODEL, VISION_MODEL } from '@/lib/claude/client';
import { isPricedModel } from '../pricing';

describe('AI_MODEL_TIERS', () => {
  it('offers exactly three plain-language choices', () => {
    expect(AI_MODEL_TIERS).toEqual(['fast', 'balanced', 'capable']);
  });

  it('has user-facing copy for every tier that never names a model id', () => {
    for (const tier of AI_MODEL_TIERS) {
      const copy = TIER_COPY[tier];
      expect(copy.label.length).toBeGreaterThan(0);
      expect(copy.description.length).toBeGreaterThan(0);
      // Alex Stone should never see "claude-opus-4-8" in the picker.
      expect(`${copy.label} ${copy.description}`).not.toMatch(/claude-|gpt-/i);
    }
  });
});

describe('isAiModelTier / coerceTier', () => {
  it('accepts the three tiers', () => {
    expect(isAiModelTier('fast')).toBe(true);
    expect(isAiModelTier('balanced')).toBe(true);
    expect(isAiModelTier('capable')).toBe(true);
  });

  it('rejects anything else', () => {
    expect(isAiModelTier('turbo')).toBe(false);
    expect(isAiModelTier(null)).toBe(false);
    expect(isAiModelTier(undefined)).toBe(false);
    expect(isAiModelTier(3)).toBe(false);
  });

  it('coerces an unknown or missing stored value to the balanced default', () => {
    // A row written before this feature, or hand-edited, must not break chat.
    expect(coerceTier(null)).toBe('balanced');
    expect(coerceTier(undefined)).toBe('balanced');
    expect(coerceTier('nonsense')).toBe('balanced');
    expect(coerceTier('capable')).toBe('capable');
  });
});

describe('modelsForTier', () => {
  it('maps fast onto the cheap model and never escalates', () => {
    const m = modelsForTier('fast');
    expect(m.anthropicPrimary).toBe(FAST_MODEL);
    expect(m.anthropicEscalation).toBe(FAST_MODEL);
    expect(m.escalates).toBe(false);
  });

  it('maps balanced onto primary with escalation retained', () => {
    const m = modelsForTier('balanced');
    expect(m.anthropicPrimary).toBe(PRIMARY_MODEL);
    expect(m.anthropicEscalation).toBe(ESCALATION_MODEL);
    expect(m.escalates).toBe(true);
  });

  it('pins capable to the strongest model with nothing to escalate to', () => {
    const m = modelsForTier('capable');
    expect(m.anthropicPrimary).toBe(ESCALATION_MODEL);
    expect(m.anthropicEscalation).toBe(ESCALATION_MODEL);
    expect(m.escalates).toBe(false);
  });

  it('gives every tier an OpenAI fallback model', () => {
    for (const tier of AI_MODEL_TIERS) {
      expect(modelsForTier(tier).openai.length).toBeGreaterThan(0);
    }
  });

  it('only ever selects models the pricing table can bill', () => {
    // A tier that selects an unpriced model would meter tokens at NULL cost —
    // the org would use AI that never draws down its credit.
    for (const tier of AI_MODEL_TIERS) {
      const m = modelsForTier(tier);
      expect(isPricedModel(m.anthropicPrimary), `${tier} primary`).toBe(true);
      expect(isPricedModel(m.anthropicEscalation), `${tier} escalation`).toBe(true);
      expect(isPricedModel(m.openai), `${tier} openai`).toBe(true);
    }
  });

  it('orders the tiers cheapest to dearest', () => {
    const rank = AI_MODEL_TIERS.map((t) => modelsForTier(t).anthropicPrimary);
    expect(rank[0]).toBe(FAST_MODEL);
    expect(rank[2]).toBe(ESCALATION_MODEL);
  });
});

describe('every model the app can actually call is priced', () => {
  /**
   * An unpriced model records cost_micros NULL. `sum()` SKIPS nulls, so that
   * spend is excluded from both balance sums — it never draws down credit and
   * the gate can never block it. Unpriced does not mean under-reported; it
   * means free and ungateable. This invariant is the cheap guard against a
   * model constant drifting away from the price table.
   */
  const CALLABLE: Record<string, string> = {
    PRIMARY_MODEL,
    ESCALATION_MODEL,
    FAST_MODEL,
    // Defaults to PRIMARY_MODEL but is env-overridable to a high-res model;
    // it is the one most likely to be re-pointed by an operator.
    VISION_MODEL,
    // The OpenAI fallback's per-tier defaults (lib/ai-credit/tier-models.ts).
    OPENAI_MODEL: process.env.OPENAI_MODEL ?? 'gpt-4o',
    OPENAI_FAST_MODEL: process.env.OPENAI_FAST_MODEL ?? 'gpt-4o-mini',
    OPENAI_CAPABLE_MODEL: process.env.OPENAI_CAPABLE_MODEL ?? 'gpt-5.6-sol',
  };

  for (const [name, model] of Object.entries(CALLABLE)) {
    it(`${name} (${model}) has a price`, () => {
      expect(isPricedModel(model), `${name} resolves to an unpriced model`).toBe(true);
    });
  }

  it('covers every model constant exported by lib/claude/client', async () => {
    // Guards the list above against a NEW model constant being added and
    // quietly escaping this invariant.
    const client = await import('@/lib/claude/client');
    const exported = Object.entries(client)
      .filter(([k, v]) => k.endsWith('_MODEL') && typeof v === 'string')
      .map(([k]) => k);
    for (const name of exported) {
      expect(Object.keys(CALLABLE), `${name} is not covered by this test`).toContain(name);
    }
  });
});
