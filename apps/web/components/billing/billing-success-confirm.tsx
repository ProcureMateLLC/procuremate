'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import * as Sentry from '@sentry/nextjs';

interface StatusResponse {
  ok: boolean;
  data?: { locked: boolean };
}

interface ConfirmResponse {
  ok: boolean;
  error?: { message?: string };
}

/**
 * Post-checkout confirm. First applies the just-completed Checkout session
 * server-side (`/api/billing/confirm-checkout` verifies it with Stripe and runs
 * the same apply the webhook does — card flag, new-subscription state, old-sub
 * supersede), so the unlock does not depend on webhook delivery. Then polls the
 * billing-lock probe until the workspace is unlocked and replaces to the
 * dashboard — navigating straight there could bounce back to /billing/locked
 * before state lands. `charged` tunes the copy: a free-trial card save didn't
 * take a payment, so we must not claim one.
 */
export function BillingSuccessConfirm({
  charged = false,
  checkoutSessionId = null,
}: {
  charged?: boolean;
  /** Stripe's `session_id` from the return URL; null when it wasn't carried. */
  checkoutSessionId?: string | null;
}) {
  const router = useRouter();
  const [slow, setSlow] = useState(false);
  // The confirm route's own message when it refused (expired / not current /
  // wrong org…) — shown only if the workspace then also fails to unlock, so the
  // customer gets the actionable reason instead of a generic "still finalizing".
  const [confirmError, setConfirmError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    let tries = 0;
    const MAX_TRIES = 12; // ~18s at 1.5s spacing
    // Mirrors confirmError for the Sentry report below: reading the state value
    // inside this effect would capture the render-time closure (always null).
    let confirmFailure: string | null = null;

    // Idempotent with the webhook, which does the same work; the poll below still
    // decides when to route. A refusal is kept for the stuck-state copy.
    const confirm = async () => {
      try {
        // No session id means the return URL lost it. Still POST — the route
        // recovers from this org's own live subscription (PM-428). Skipping the
        // call entirely, as this used to, left the unlock depending solely on a
        // webhook that may never arrive, and the customer stuck behind the paywall.
        const res = await fetch('/api/billing/confirm-checkout', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(checkoutSessionId ? { session_id: checkoutSessionId } : {}),
        });
        if (!res.ok) {
          const body = (await res.json().catch(() => null)) as ConfirmResponse | null;
          const message = body?.error?.message ?? null;
          console.warn('billing confirm: confirm-checkout returned', res.status, message);
          confirmFailure = message;
          if (active) setConfirmError(message);
        }
      } catch (err) {
        // A network failure here is exactly as fatal as a refusal — surface it
        // rather than letting the stuck state claim we are "still finalizing".
        console.warn('billing confirm: confirm-checkout request failed', err);
        confirmFailure = 'We could not reach ProcureMate to finish setting up.';
        if (active) setConfirmError(confirmFailure);
      }
    };

    const poll = async () => {
      if (!active) return;
      tries += 1;
      try {
        const res = await fetch('/api/billing/status', { cache: 'no-store' });
        const body = (await res.json()) as StatusResponse;
        if (active && res.ok && body.data?.locked === false) {
          router.replace('/dashboard');
          return;
        }
      } catch {
        // Network blip — keep polling until the cap.
      }
      if (!active) return;
      if (tries >= MAX_TRIES) {
        // Still locked after the cap — both the confirm above and the webhook have
        // failed to unlock. A customer stuck here is an incident, so record it
        // where someone will see it (browser console output is not collected).
        // Do NOT offer a "go to dashboard" link: the app-shell gate would re-lock
        // and bounce them straight back to the paywall (a loop). Offer a re-check.
        // Two genuinely different failures used to share this one message, so the
        // issue could not be triaged from Sentry alone: a refused/failed confirm,
        // and a return URL that never carried a session id. Separate them.
        Sentry.captureMessage(
          checkoutSessionId
            ? 'billing: workspace still locked after post-checkout confirm'
            : 'billing: workspace still locked, return URL carried no checkout session id',
          {
            level: 'error',
            extra: { checkoutSessionId, tries, confirmError: confirmFailure },
          },
        );
        setSlow(true);
        return;
      }
      setTimeout(() => void poll(), 1500);
    };

    void confirm().then(() => {
      if (active) void poll();
    });
    return () => {
      active = false;
    };
  }, [router, checkoutSessionId]);

  return (
    <p style={{ marginTop: 24, fontSize: 14, color: 'rgba(255,255,255,.7)' }} aria-live="polite">
      {slow ? (
        <>
          {confirmError
            ? `We couldn’t apply that checkout: ${confirmError}. `
            : 'We’re still finalizing your account — this can take a minute. '}
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{
              background: 'none',
              border: 'none',
              padding: 0,
              color: 'white',
              textDecoration: 'underline',
              cursor: 'pointer',
              font: 'inherit',
            }}
          >
            Check again
          </button>
          . If it doesn’t clear, email{' '}
          <a href="mailto:support@procuremateai.com" style={{ color: 'white' }}>
            support@procuremateai.com
          </a>
          .
        </>
      ) : charged ? (
        'Unlocking your workspace — one moment…'
      ) : (
        'Taking you to your dashboard — one moment…'
      )}
    </p>
  );
}
