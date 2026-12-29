import * as Sentry from '@sentry/nextjs';
import { nodeProfilingIntegration } from '@sentry/profiling-node';
import { scrubEvent, scrubLog, isServerActionNotFound } from '@/lib/observability/scrub';

const dsn = process.env.SENTRY_DSN;

if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env.VERCEL_ENV ?? process.env.NODE_ENV ?? 'development',
    release: process.env.VERCEL_GIT_COMMIT_SHA,
    // Attach default request context (IP, headers) to events. The beforeSend
    // scrub still strips secrets/cookies/body and redacts email, so the
    // sensitive parts never ship — this just adds non-secret context.
    sendDefaultPii: true,
    tracesSampleRate: 0.1,
    // Continuous profiling: capture a CPU profile while a sampled trace is
    // active. The native profiler binary is bundled in @sentry/profiling-node
    // for every platform/Node-ABI, so the Linux Vercel build needs no download.
    profileSessionSampleRate: 1.0,
    profileLifecycle: 'trace',
    // Sentry Logs: structured logs (Sentry.logger.*, bridged from lib/logger.ts)
    // are searchable and trace-correlated. Scrubbed for sensitive attributes.
    enableLogs: true,
    // AI/LLM monitoring: auto-instruments the Anthropic (Claude) SDK — model,
    // token usage, latency, and errors per call. recordInputs/recordOutputs are
    // pinned OFF (they otherwise follow sendDefaultPii) so prompts/responses
    // (invoice + chat PII) never leave the process — only span metadata. Node
    // runtime only (Claude isn't called from edge).
    integrations: [
      Sentry.anthropicAIIntegration({ recordInputs: false, recordOutputs: false }),
      nodeProfilingIntegration(),
    ],
    // Drop unactionable Next.js deploy-skew "Server Action not found" noise
    // (PM-328) before scrubbing.
    beforeSend: (event) => (isServerActionNotFound(event) ? null : scrubEvent(event)),
    beforeSendLog: (log) => scrubLog(log),
  });
}
