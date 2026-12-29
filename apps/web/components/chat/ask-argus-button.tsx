'use client';

import { I } from '@/components/design/icons';
import { dispatchMateAsk } from '@/lib/chat/ask-event';

interface AskArgusButtonProps {
  /** The question sent to Argus (auto-sent) when the button is clicked. */
  prompt: string;
  /** Visible button text; also the button's accessible name. */
  label: string;
  /** Which `.pm-btn` modifier to use. Omit for the plain button. */
  variant?: 'ghost' | 'aqua';
  className?: string;
}

/**
 * The generic "seeded Argus" affordance: a sparkle-marked button that opens the
 * Argus assistant pre-loaded with `prompt`. Domain-agnostic — the caller builds
 * the prompt. Reuses the shared `.pm-btn` classes and the sparkle glyph so it
 * reads consistently on every surface.
 */
export function AskArgusButton({ prompt, label, variant, className }: AskArgusButtonProps) {
  const modifier = variant === 'aqua' ? 'is-aqua' : variant === 'ghost' ? 'is-ghost' : '';
  const cls = ['pm-btn', modifier, className].filter(Boolean).join(' ');
  return (
    <button type="button" className={cls} onClick={() => dispatchMateAsk(prompt)}>
      <span aria-hidden="true" style={{ display: 'inline-flex' }}>
        {I.sparkle}
      </span>
      {label}
    </button>
  );
}
