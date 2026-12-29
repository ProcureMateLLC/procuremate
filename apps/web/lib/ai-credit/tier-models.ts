/**
 * Tier -> concrete model mapping. SERVER ONLY.
 *
 * Split out of ./tiers because it imports lib/claude/client, which pulls in the
 * Anthropic Node SDK. The settings picker is a client component and imports the
 * tier labels; if the two lived together, `next build` would try to bundle the
 * Node SDK (and `node:path`) for the browser and fail.
 */
import 'server-only';
import { PRIMARY_MODEL, ESCALATION_MODEL, FAST_MODEL } from '@/lib/claude/client';
import type { AiModelTier } from './tiers';

export interface TierModels {
  anthropicPrimary: string;
  anthropicEscalation: string;
  /** Model used when the OpenAI fallback provider takes over. */
  openai: string;
  /** Whether the per-message complexity router may escalate on this tier. */
  escalates: boolean;
}

/**
 * The cheap OpenAI model. Exported because the title-generation fallback always
 * uses the fast tier regardless of the org's chat tier (it mirrors the Anthropic
 * side, which always uses FAST_MODEL there).
 */
export const OPENAI_FAST = process.env.OPENAI_FAST_MODEL ?? 'gpt-4o-mini';
const OPENAI_BALANCED = process.env.OPENAI_MODEL ?? 'gpt-4o';
const OPENAI_CAPABLE = process.env.OPENAI_CAPABLE_MODEL ?? 'gpt-5.6-sol';

export function modelsForTier(tier: AiModelTier): TierModels {
  switch (tier) {
    case 'fast':
      // Nothing to escalate to — the point of this tier is a predictable floor
      // on spend, which an escalation would defeat.
      return {
        anthropicPrimary: FAST_MODEL,
        anthropicEscalation: FAST_MODEL,
        openai: OPENAI_FAST,
        escalates: false,
      };
    case 'capable':
      // Already at the strongest model, so there is nowhere to escalate.
      return {
        anthropicPrimary: ESCALATION_MODEL,
        anthropicEscalation: ESCALATION_MODEL,
        openai: OPENAI_CAPABLE,
        escalates: false,
      };
    case 'balanced':
    default:
      return {
        anthropicPrimary: PRIMARY_MODEL,
        anthropicEscalation: ESCALATION_MODEL,
        openai: OPENAI_BALANCED,
        escalates: true,
      };
  }
}
