'use client';

import { useSyncExternalStore, type ReactNode } from 'react';
import { MateSearchBar } from '@/components/design/mate-search-bar';
import { PageHeader } from '@/components/design/page-header';
import { dispatchMateAsk } from '@/lib/chat/ask-event';
import { greetingPhase, greetingText, type GreetingPhase } from './greeting';

/**
 * Home hero: the centered greeting, the one-line "needs attention" summary, cameras, the
 * shared "Ask Argus" bar (the same `MateSearchBar` the rest of the app uses —
 * relocated here from the top strip on this page), and a row of suggestion chips.
 *
 * Each chip seeds Argus with a plain-language question through the existing
 * `pm:mate-ask` event (`dispatchMateAsk`), the same seam `AskArgusButton` uses —
 * so clicking a chip drops the user straight into a relevant answer instead of a
 * blank composer.
 *
 * Chips ask; they never act. "Make a request" and "Receive a delivery" used to
 * sit here as well as in the action row below, and the chip was the worse of the
 * two — it opened a conversation about doing the thing instead of doing it. The
 * chips that remain are questions only Argus can answer.
 */

const CHIPS: { label: string; prompt: string }[] = [
  { label: "What's low?", prompt: 'What is low right now and needs restocking?' },
  { label: 'What changed today?', prompt: 'What changed in my inventory today?' },
  { label: 'Where can I save?', prompt: 'Where can I save money on what I buy?' },
];

// The clock never notifies; React re-reads the snapshot on each render.
const unsubscribeNothing = () => undefined;
const noSubscription = () => unsubscribeNothing;

export function HomeHero({
  firstName,
  serverPhase,
  subtitle,
  subtitleAction = null,
  cameraSection,
}: {
  firstName: string;
  /** The server's guess from the request's time zone; null when it has none. */
  serverPhase: GreetingPhase | null;
  subtitle: string;
  /** One next step beside the subtitle, e.g. Set targets. */
  subtitleAction?: ReactNode;
  cameraSection: ReactNode;
}) {
  // Server render and hydration use the server's guess; the browser then reads
  // the reader's own clock, so the phase is right even when the guess was not.
  const phase = useSyncExternalStore(
    noSubscription,
    () => greetingPhase(new Date().getHours()),
    () => serverPhase,
  );
  return (
    <div className="pm-home-hero">
      <PageHeader
        size="large-title"
        title={greetingText(phase, firstName)}
        subtitle={
          <>
            {subtitle}
            {subtitleAction ? <> {subtitleAction}</> : null}
          </>
        }
      />
      {cameraSection}
      <MateSearchBar />
      <div className="pm-home-chips">
        {CHIPS.map((c) => (
          <button
            key={c.label}
            type="button"
            className="pm-home-chip"
            onClick={() => dispatchMateAsk(c.prompt)}
          >
            {c.label}
          </button>
        ))}
      </div>
    </div>
  );
}
