/**
 * The org-facing model choice.
 *
 * Orgs pick a plain-language TIER, never a model id. Alex Stone does not know
 * what "claude-opus-4-8" means, and model ids churn — keeping the mapping in
 * code means swapping a model later touches zero org rows.
 *
 * This module is CLIENT-SAFE on purpose: the settings picker imports TIER_COPY,
 * and the tier->model mapping lives in ./tier-models because it needs the
 * Anthropic SDK, which must never reach the browser bundle.
 */

export const AI_MODEL_TIERS = ['fast', 'balanced', 'capable'] as const;
export type AiModelTier = (typeof AI_MODEL_TIERS)[number];

export const DEFAULT_TIER: AiModelTier = 'balanced';

export function isAiModelTier(value: unknown): value is AiModelTier {
  return typeof value === 'string' && (AI_MODEL_TIERS as readonly string[]).includes(value);
}

/** Any stored value that isn't a known tier falls back to the default. Rows
 *  written before this feature — and hand-edited ones — must not break chat. */
export function coerceTier(value: unknown): AiModelTier {
  return isAiModelTier(value) ? value : DEFAULT_TIER;
}

/** Copy for the settings picker. Deliberately free of model ids and jargon. */
export const TIER_COPY: Record<AiModelTier, { label: string; description: string }> = {
  fast: {
    label: 'Fast & cheap',
    description: 'Quick answers for everyday questions. Uses the least credit.',
  },
  balanced: {
    label: 'Balanced',
    description:
      'Recommended. Handles everyday questions cheaply and automatically thinks harder on complex ones.',
  },
  capable: {
    label: 'Most capable',
    description: 'Deepest reasoning on hard questions. Uses your credit fastest.',
  },
};
