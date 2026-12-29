'use client';

import { I } from '@/components/design/icons';
import { dispatchMateAsk } from '@/lib/chat/ask-event';
import type { SeededPrompt } from '@/lib/chat/page-prompts';

/**
 * A row of one-tap questions for the page you are on.
 *
 * Built on the two things that already exist rather than a third: the
 * `pm:mate-ask` event (`dispatchMateAsk`, the same seam `AskArgusButton` uses)
 * and the `.mate-suggest` chip styling introduced for in-conversation
 * follow-ups. Same look, same meaning — "one tap to ask Argus" — whether the
 * chip comes from the engine mid-conversation or from the page you're standing
 * on.
 *
 * The prompts themselves live in `lib/chat/page-prompts.ts`, where a test holds
 * them to the rule that every one maps to a tool Argus actually has.
 */
export function ArgusPageChips({ prompts }: { prompts: SeededPrompt[] }) {
  if (prompts.length === 0) return null;
  return (
    <div className="argus-chips">
      <span className="argus-chips__label">
        <span aria-hidden="true" className="argus-chips__spark">
          {I.sparkle}
        </span>
        Ask Argus
      </span>
      {prompts.map((p) => (
        <button
          key={p.prompt}
          type="button"
          className="mate-suggest"
          onClick={() => dispatchMateAsk(p.prompt)}
        >
          {p.label}
        </button>
      ))}
    </div>
  );
}
