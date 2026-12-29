import * as Sentry from '@sentry/nextjs';
import {
  scrubEvent,
  scrubLog,
  isServiceWorkerNoise,
  isInAppBridgeNoise,
  isNavigationAbortNoise,
  isPlatformNetworkNoise,
} from '@/lib/observability/scrub';

// Browser-runtime Sentry init. Next.js loads this file automatically for the
// client (the modern replacement for `sentry.client.config.ts`, and the form
// Turbopack requires). No-op when the public DSN is unset.
const dsn = process.env.NEXT_PUBLIC_SENTRY_DSN;

function keepFeedbackDialogScrollable() {
  window.requestAnimationFrame(() => {
    const host = document.getElementById('sentry-feedback');
    const shadowRoot = host?.shadowRoot;

    if (!shadowRoot || shadowRoot.getElementById('procuremate-feedback-scroll-fix')) {
      return;
    }

    const style = document.createElement('style');
    style.id = 'procuremate-feedback-scroll-fix';
    style.textContent = `
      .dialog__position {
        max-height: calc(100dvh - (2 * var(--page-margin)));
        min-height: 0;
      }

      .dialog__content,
      .form,
      .form__right,
      .editor {
        min-height: 0;
      }

      .dialog__content {
        overscroll-behavior: contain;
      }

      .dialog__position:has(.editor) .form {
        overflow: auto;
      }

      @media (max-height: 820px), (max-width: 980px) {
        .dialog__position:has(.editor) {
          inset: 12px;
          max-height: calc(100dvh - 24px);
        }

        .dialog__position:has(.editor) .dialog__content {
          padding: 16px;
        }

        .dialog__position:has(.editor) .form {
          flex-direction: column;
          overflow: auto;
        }

        .dialog__position:has(.editor) .form__right {
          width: 100%;
          overflow: visible;
        }

        .dialog__position:has(.editor) .editor {
          flex: 0 0 auto;
          min-height: 280px;
          max-height: 52dvh;
        }
      }
    `;
    shadowRoot.appendChild(style);
  });
}

if (dsn) {
  Sentry.init({
    dsn,
    environment: process.env.NEXT_PUBLIC_VERCEL_ENV ?? 'development',
    release: process.env.NEXT_PUBLIC_VERCEL_GIT_COMMIT_SHA,
    sendDefaultPii: true,
    tracesSampleRate: 0.1,
    // Browser profiling: CPU profiles for sampled page loads / navigations.
    // Sampled relative to traced transactions; needs the `Document-Policy:
    // js-profiling` response header (set in next.config.js). Chromium-only, no
    // extra dependency.
    profilesSampleRate: 0.1,
    // Session Replay: 10% of all sessions, 100% of sessions with an error.
    // Privacy-first — mask all text and block media (invoices/chat can be PII).
    replaysSessionSampleRate: 0.1,
    replaysOnErrorSampleRate: 1.0,
    enableLogs: true,
    integrations: [
      Sentry.replayIntegration({ maskAllText: true, blockAllMedia: true }),
      Sentry.browserProfilingIntegration(),
      // User feedback widget: lets users send feedback (and attach a
      // screenshot) straight to Sentry. `autoInject: false` suppresses the
      // SDK's own floating bottom-right button — it overlapped page content on
      // every screen. The single entry point is now Settings → Workspace
      // ("Report a bug"), which calls `attachTo` on its own button.
      Sentry.feedbackIntegration({
        autoInject: false,
        colorScheme: 'system',
        onFormOpen: keepFeedbackDialogScrollable,
      }),
    ],
    // Drop unactionable third-party noise before scrubbing: service-worker
    // prefetch failures (PM-233), Meta in-app-browser bridge errors (PM-368),
    // the App Router's own pagehide fetch aborts (PM-398), and the frameless
    // platform NetworkError raised by a global browser handler (PM-509).
    beforeSend: (event) =>
      isServiceWorkerNoise(event) ||
      isInAppBridgeNoise(event) ||
      isNavigationAbortNoise(event) ||
      isPlatformNetworkNoise(event)
        ? null
        : scrubEvent(event),
    beforeSendLog: (log) => scrubLog(log),
  });
}

// Instruments App Router client-side navigations as Sentry spans (App Router
// reads this export from instrumentation-client.ts).
export const onRouterTransitionStart = Sentry.captureRouterTransitionStart;
