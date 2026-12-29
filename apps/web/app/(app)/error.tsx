'use client';

import { useEffect } from 'react';
import Link from 'next/link';
import * as Sentry from '@sentry/nextjs';
import { useRequestId } from '@/components/observability/request-id-provider';

/**
 * Error boundary for the authenticated app shell.
 *
 * Until this existed, a render crash inside `/dashboard`, `/inventory`,
 * `/locations` and every other authed route fell through to `app/error.tsx` —
 * which replaces the whole page, drops the sidebar, and quotes `error.digest`.
 * A digest is a build-scoped hash of the error text: it groups occurrences, but
 * nothing ties it to the request that produced one. Support could not get from
 * a user's screenshot to a log line.
 *
 * This boundary renders *inside* the shell (the sidebar and topstrip stay), and
 * quotes the `x-request-id` — the same value the response header carried, the
 * Sentry event is tagged with, and every server log line of that request now
 * has. One reference, three places to search.
 *
 * Tone follows the design principles: urgency is reserved for things that need
 * money or action. A crash needs neither, so this reads calm and says plainly
 * that nothing was changed — which matters in a product whose whole job is
 * being the truth about stock levels.
 */
export default function AppError({
  error,
  reset,
}: {
  error: Error & { digest?: string };
  reset: () => void;
}) {
  const requestId = useRequestId();

  // A React error boundary HANDLES the error, so it never reaches Sentry's
  // global handler — without this every crash caught here is invisible.
  // Mirrors app/error.tsx, plus the correlation id so the event and the
  // server-side trail of the same request are one search apart.
  useEffect(() => {
    Sentry.withScope((scope) => {
      if (requestId) scope.setTag('request_id', requestId);
      scope.setTag('boundary', 'app-shell');
      Sentry.captureException(error);
    });
  }, [error, requestId]);

  const reference = requestId ?? error.digest;

  return (
    <div className="pm-crash">
      <div className="pm-card is-hero pm-crash-card">
        <h1 className="pm-crash-title">This screen didn&rsquo;t load</h1>
        <p className="pm-crash-body">
          Something went wrong on our end. Your data is safe &mdash; nothing was changed.
        </p>

        <div className="pm-crash-actions">
          <button type="button" className="pm-btn is-primary" onClick={reset}>
            Try again
          </button>
          <Link className="pm-btn is-ghost" href="/dashboard">
            Go to dashboard
          </Link>
        </div>

        {reference && (
          <p className="pm-crash-ref">
            If it keeps happening, send us this reference:{' '}
            <code className="pm-crash-code">{reference}</code>
          </p>
        )}
      </div>
    </div>
  );
}
