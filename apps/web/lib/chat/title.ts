/**
 * Conversation-title generation for Argus chat. After the first user+assistant
 * exchange, the cheap model distills the exchange into a short, human-readable
 * title so the threads sidebar reads "Restock gloves this week" instead of the
 * generic "New conversation" (or a raw truncation of the first message).
 *
 * Best-effort and non-load-bearing: any failure (or no API key, as in tests/CI)
 * returns null and the caller leaves the existing title untouched.
 *
 * This call IS metered. It previously was not — the meter counted one row per
 * chat turn while a turn really made several API calls (loop iterations, the
 * explainer pass, and this title call), so reported usage was a fraction of
 * real spend. Every call that costs money now draws down the org's credit.
 *
 * Falls back to OpenAI (via the same adapter the chat loop uses) when Anthropic
 * fails, so threads still auto-name during an Anthropic outage.
 */
import { FAST_MODEL, getAnthropic } from '@/lib/claude/client';
import { meterAiUsage, type AiMeter } from '@/lib/ai-credit/record';
import { OPENAI_FAST } from '@/lib/ai-credit/tier-models';
import { logger } from '@/lib/logger';
import { createStreamingOpenAI } from './openai-stream';

/** The placeholder a thread carries until it earns a real title. */
export const DEFAULT_THREAD_TITLE = 'New conversation';

const MAX_TITLE_LEN = 60;

/** Trim, strip wrapping quotes, drop trailing punctuation, and cap the length. */
export function sanitizeTitle(raw: string): string {
  const cleaned = raw
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/^["'`]+|["'`]+$/g, '')
    .replace(/[\s.,;:!?…]+$/u, '')
    .trim();
  return cleaned.length > MAX_TITLE_LEN ? `${cleaned.slice(0, MAX_TITLE_LEN).trim()}…` : cleaned;
}

function titlePrompt(userMessage: string, assistantText: string): string {
  return (
    'Write a SHORT title (3–6 words, Title Case, no quotes, no trailing punctuation) ' +
    'naming what this assistant conversation is about. Reply with ONLY the title.\n\n' +
    `User: ${userMessage.slice(0, 500)}\n` +
    `Assistant: ${assistantText.slice(0, 500)}`
  );
}

/**
 * Distill the opening exchange into a 3–6 word title. Returns null when neither
 * provider is available or produces nothing usable, so the caller can keep the
 * existing title rather than overwrite it with a placeholder.
 */
export async function generateThreadTitle(
  userMessage: string,
  assistantText: string,
  meter: AiMeter,
): Promise<string | null> {
  const prompt = titlePrompt(userMessage, assistantText);

  // Primary: Anthropic fast model.
  if (process.env.ANTHROPIC_API_KEY) {
    try {
      const anthropic = getAnthropic();
      const response = await anthropic.messages.create({
        model: FAST_MODEL,
        max_tokens: 24,
        metadata: { user_id: 'web:mate-chat-title' },
        messages: [{ role: 'user', content: prompt }],
      });
      await meterAiUsage(meter, response.model ?? FAST_MODEL, 'chat', response.usage);
      const title = sanitizeTitle(
        response.content.map((b) => (b.type === 'text' ? b.text : '')).join(''),
      );
      if (title.length > 0) return title;
    } catch (err) {
      logger.warn('mate-chat title: Anthropic failed, trying OpenAI fallback', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // Fallback: OpenAI (best-effort), through the shared streaming adapter.
  const openaiKey = process.env.OPENAI_API_KEY;
  if (openaiKey) {
    try {
      // The Anthropic side always uses FAST_MODEL for titles regardless of the
      // org's chat tier, so the fallback uses the cheap OpenAI model to match —
      // a title never warrants the balanced/capable model's cost.
      const openai = createStreamingOpenAI({
        apiKey: openaiKey,
        model: OPENAI_FAST,
      });
      const res = await openai
        .streamMessage({
          model: FAST_MODEL,
          max_tokens: 24,
          system: [],
          messages: [{ role: 'user', content: prompt }],
          tools: [],
        })
        .finalMessage();
      await meterAiUsage(meter, res.model ?? OPENAI_FAST, 'chat', res.usage, {
        provider: 'openai',
      });
      const title = sanitizeTitle(
        res.content.map((b) => (b.type === 'text' ? b.text : '')).join(''),
      );
      if (title.length > 0) return title;
    } catch (err) {
      logger.warn('mate-chat title: OpenAI fallback failed; keeping existing title', {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  return null;
}
