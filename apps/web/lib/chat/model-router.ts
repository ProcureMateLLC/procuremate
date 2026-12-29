// Per-turn model selection for Argus chat. Most turns are routine lookups
// ("how many gloves", "what's in Storage") that the primary model handles well
// and cheaply; a minority are analytical — comparisons, causal "why", multi-
// surface reasoning, optimization — where the stronger escalation model earns
// its cost. This picks between them from the user's message alone.
//
// Pure + deterministic PER MESSAGE: an identical turn always routes the same
// way, so it never randomly re-routes. (A conversation can still switch models
// turn-to-turn as complexity changes — each switch pays a one-turn prompt-cache
// miss on the newly selected model.) Kept deliberately conservative —
// escalation is the exception, not the default — to respect the org's LLM spend.
import { DEFAULT_TIER, type AiModelTier } from '@/lib/ai-credit/tiers';
import { modelsForTier } from '@/lib/ai-credit/tier-models';

// Analytical asks that reward the stronger model. Specific on purpose: routine
// stock/where/price lookups must NOT match, or every turn escalates.
const ESCALATION_TRIGGERS: RegExp[] = [
  /\bwhy\b/i,
  /\bcompare\b|\bcomparison\b|\bversus\b|\bvs\.?\b/i,
  /\banaly[sz]e\b|\banaly[sz]is\b/i,
  /\btrade[-\s]?off/i,
  /\breconcile\b|\breconciliation\b/i,
  /\boptimi[sz]e\b/i,
  /\bwalk me through\b|\bbreak (?:it|this|that) down\b|\bstep[-\s]?by[-\s]?step\b/i,
  /\bacross (?:all )?(?:rooms|buildings|locations|vendors)\b/i,
  /\bwhich (?:vendor|option|one)\b.*\b(?:best|most|cheapest|reliable|worth)\b/i,
];

// Long, detailed asks tend to bundle several constraints — worth the stronger
// model even without a keyword hit.
const LONG_MESSAGE_CHARS = 320;

export interface ChatModelChoice {
  model: string;
  escalated: boolean;
}

/**
 * Pick the chat model for a turn, within the org's chosen tier.
 *
 * The tier decides WHICH models are on the table; this decides which of them
 * answers a given message. Only the balanced tier has two models to choose
 * between — `fast` and `capable` each pin a single model, because the reason to
 * pick either is predictability (a floor on spend, or the best answer every
 * time) and a per-message switch would defeat that.
 *
 * `enabled: false` is the operational off-switch for escalation, so it can be
 * reined in for spend without a code change. It only means anything on the tier
 * that actually escalates.
 */
export function chooseChatModel(
  userMessage: string,
  opts?: { enabled?: boolean; tier?: AiModelTier },
): ChatModelChoice {
  const models = modelsForTier(opts?.tier ?? DEFAULT_TIER);
  if (!models.escalates) return { model: models.anthropicPrimary, escalated: false };
  if (opts?.enabled === false) return { model: models.anthropicPrimary, escalated: false };

  const msg = userMessage.trim();
  const complex =
    msg.length >= LONG_MESSAGE_CHARS || ESCALATION_TRIGGERS.some((re) => re.test(msg));
  return complex
    ? { model: models.anthropicEscalation, escalated: true }
    : { model: models.anthropicPrimary, escalated: false };
}
