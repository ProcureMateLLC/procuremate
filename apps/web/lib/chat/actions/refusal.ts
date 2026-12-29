import { ToolError } from '@/lib/chat/sanitize';
import type { SanitizedErrorCategory } from '@/lib/chat/types';

const REFUSAL_CATEGORY: Record<string, SanitizedErrorCategory> = {
  invalid: 'invalid input',
  conflict: 'invalid input',
  forbidden: 'permission denied',
  'not found': 'not found',
};

/**
 * Our gated RPCs and engines refuse with a prefixed sentence — `invalid: a room
 * with that name already exists`, `conflict: selected delivery is no longer
 * awaiting receipt`, `forbidden: …`, `not found: …` — which the HTTP routes map
 * to a 4xx carrying the text. On the chat side only a ToolError's detail reaches
 * the receipt, so a confirm wraps its engine call and rethrows through this:
 * a refusal becomes the sentence, anything else stays raw and collapses to a
 * category. Its own module so action files can import it without a cycle
 * through the registry.
 */
export function refusalToToolError(err: unknown): unknown {
  const message = err instanceof Error ? err.message : '';
  const match = /^(invalid|conflict|forbidden|not found):\s*(.+)/i.exec(message);
  if (!match) return err;
  return new ToolError(REFUSAL_CATEGORY[match[1]!.toLowerCase()]!, match[2]!);
}
