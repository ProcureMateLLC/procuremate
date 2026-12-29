import * as Sentry from '@sentry/nextjs';
import { scrubEvent, scrubLog, isServerActionNotFound } from '@/lib/observability/scrub';

const dsn = process.env.SENTRY_DSN;

if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? 'development',
    release: process.env.VERCEL_GIT_COMMIT_SHA,
    sendDefaultPii: true,
    tracesSampleRate: 0.1,
    enableLogs: true,
    // Drop unactionable Next.js deploy-skew "Server Action not found" noise
    // (PM-328) before scrubbing.
    beforeSend: (event) => (isServerActionNotFound(event) ? null : scrubEvent(event)),
    beforeSendLog: (log) => scrubLog(log),
  });
}
