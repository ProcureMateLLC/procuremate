/**
 * The one way a handheld reads a quantity a person typed.
 *
 * Shared because two surfaces now ask the same question — a confirmed shelf
 * count and a delivery check-in — and they must answer it identically. A blank
 * box is unresolved, never zero: "I have not said" and "there are none" are
 * different facts, and quietly turning one into the other writes a count nobody
 * asserted.
 */
export type QuantityInput =
  Readonly<{ ok: true; value: number }> | Readonly<{ ok: false; reason: string }>;

export function parseQuantityInput(raw: string): QuantityInput {
  const trimmed = raw.trim();
  if (trimmed === '') return { ok: false, reason: 'Enter a count' };
  if (!/^\d+$/.test(trimmed)) return { ok: false, reason: 'Use a whole number' };
  const value = Number(trimmed);
  if (!Number.isSafeInteger(value)) return { ok: false, reason: 'That count is too large' };
  return { ok: true, value };
}
