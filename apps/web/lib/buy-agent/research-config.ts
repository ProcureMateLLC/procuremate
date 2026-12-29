import { getEnv } from '@/lib/env';

/**
 * Env the price-research engine requires to function. Research needs BOTH the
 * Claude API (query generation + extraction) AND the Tavily web-search backend
 * (`tavily.ts` throws without it) — missing either means the engine silently
 * skips every item and writes zero recommendations. Routes call this and return
 * 503 when it is non-null so the failure is loud instead of a 200 with no recs.
 *
 * Reads the validated env, not raw process.env, so a placeholder value counts
 * as missing here exactly as it does at boot (PM-338) — one definition of
 * "configured".
 *
 * Returns the name of the first missing env var, or null when fully configured.
 */
export function missingResearchEnv(): string | null {
  const env = getEnv();
  if (!env.ANTHROPIC_API_KEY) return 'ANTHROPIC_API_KEY';
  if (!env.TAVILY_API_KEY) return 'TAVILY_API_KEY';
  return null;
}
