import * as Sentry from '@sentry/nextjs';

/**
 * Next.js calls this once at server startup. Validates env (fail fast) and
 * loads the runtime-appropriate Sentry config (no-op when DSN unset).
 */
export async function register() {
  if (process.env.NEXT_RUNTIME === 'nodejs') {
    const { validateEnv } = await import('./lib/env');
    validateEnv();
    await import('./sentry.server.config');
  }
  if (process.env.NEXT_RUNTIME === 'edge') {
    await import('./sentry.edge.config');
  }
}

// Captures errors thrown in nested React Server Components / route handlers.
export const onRequestError = Sentry.captureRequestError;
