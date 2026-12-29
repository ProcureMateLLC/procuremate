/** Argus tokens are product usage credits: 100 tokens per US dollar of AI spend.
 * They are not the input/output tokens counted by a language model. */
export function formatArgusTokens(micros: number): string {
  const safe = Number.isFinite(micros) && micros > 0 ? micros : 0;
  return (Math.round((safe / 10_000) * 100) / 100).toLocaleString('en-US', {
    maximumFractionDigits: 2,
  });
}
