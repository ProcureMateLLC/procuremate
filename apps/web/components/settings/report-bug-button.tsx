'use client';

import { useEffect, useRef, useState } from 'react';
import * as Sentry from '@sentry/nextjs';

/**
 * "Report a bug" — opens Sentry's user-feedback dialog.
 *
 * The SDK ships this as a floating bottom-right button (`autoInject`), which
 * sat on top of page content everywhere. We turn that off in
 * `instrumentation-client.ts` and attach the same dialog to this button, so
 * the feature keeps working from one deliberate place instead of following the
 * user around.
 *
 * Sentry is a no-op without `NEXT_PUBLIC_SENTRY_DSN` (local dev), so
 * `getFeedback()` can come back undefined — say so rather than rendering a
 * button that does nothing.
 */
export function ReportBugButton() {
  const ref = useRef<HTMLButtonElement>(null);
  const [ready, setReady] = useState(false);

  useEffect(() => {
    const feedback = Sentry.getFeedback();
    const el = ref.current;
    if (!feedback || !el) return;

    setReady(true);
    return feedback.attachTo(el);
  }, []);

  return (
    <div style={{ display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 10 }}>
      <button
        ref={ref}
        type="button"
        className="pm-btn"
        disabled={!ready}
        title={ready ? 'Describe the problem and attach a screenshot' : undefined}
      >
        Report a bug
      </button>
      {!ready && (
        <span style={{ fontSize: 12, color: 'var(--pm-ink-3)', fontWeight: 500 }}>
          Bug reporting isn&apos;t available in this environment.
        </span>
      )}
    </div>
  );
}
