'use client';

import * as Sentry from '@sentry/nextjs';
import NextError from 'next/error';
import { useEffect } from 'react';

/**
 * Top-level error boundary for App Router. Reports the crash to Sentry (no-op
 * when unconfigured) and renders the default Next.js error page when something
 * blows up above the route's own error.tsx. Without the capture here, React
 * render errors that reach the global boundary never reach Sentry.
 */
export default function GlobalError({ error }: { error: Error & { digest?: string } }) {
  useEffect(() => {
    Sentry.captureException(error);
  }, [error]);

  return (
    <html>
      <body>
        {/* `statusCode={0}` tells NextError to use its generic message. */}
        <NextError statusCode={0} />
      </body>
    </html>
  );
}
