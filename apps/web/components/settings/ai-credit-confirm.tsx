'use client';

import { useEffect, useRef, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

/**
 * Grants purchased credit on return from Stripe Checkout.
 *
 * The `checkout.session.completed` webhook also grants, and both insert against
 * the same UNIQUE stripe_session_id — whichever lands second is a harmless
 * no-op. This path exists because the production webhook secret is currently
 * mismatched, so webhook-only would charge the customer and grant nothing.
 *
 * All the money facts (paid? how much? which org?) are read from Stripe
 * server-side; this component sends only the opaque session id.
 */
export function AiCreditConfirm() {
  const router = useRouter();
  const params = useSearchParams();
  const sessionId = params.get('credit_session');
  const [state, setState] = useState<'idle' | 'working' | 'done' | 'pending' | 'error'>('idle');
  // StrictMode double-invokes effects in dev (React 19); without this the confirm
  // fires twice. Harmless (the DB rejects the duplicate) but noisy.
  const attempted = useRef<string | null>(null);

  useEffect(() => {
    if (!sessionId || attempted.current === sessionId) return;
    attempted.current = sessionId;
    setState('working');

    void (async () => {
      try {
        const res = await fetch('/api/ai-credit/confirm', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ session_id: sessionId }),
        });
        const body = (await res.json().catch(() => null)) as {
          data?: { granted?: boolean; pending?: boolean };
        } | null;

        // res.ok alone is NOT enough: a still-settling payment comes back 202,
        // which is ok=true. Reading only the status announced credit the org
        // did not have — and then stripped the session id needed to retry.
        if (!res.ok) {
          setState('error');
          return;
        }
        if (body?.data?.pending) {
          setState('pending');
          return; // keep credit_session in the URL so a retry is still possible
        }

        setState('done');
        // Drop the session id so a refresh doesn't re-confirm, then re-render
        // the server component with the new balance.
        router.replace('/settings/ai-usage');
        router.refresh();
      } catch {
        setState('error');
      }
    })();
  }, [sessionId, router]);

  if (!sessionId || state === 'idle') return null;

  if (state === 'pending') {
    return (
      <div className="rounded-lg border border-warning/40 bg-warning/5 p-3 text-body-sm text-navy">
        Your payment is still processing. We’ll add the credit as soon as it clears — you don’t need
        to pay again.
      </div>
    );
  }

  if (state === 'error') {
    return (
      <div className="rounded-lg border border-danger/40 bg-danger/5 p-3 text-body-sm text-danger">
        Your payment went through, but we couldn’t add the credit automatically. Refresh in a moment
        — if it still isn’t here, contact support and nothing will be charged twice.
      </div>
    );
  }

  return (
    <div className="rounded-lg border border-aqua/40 bg-aqua/5 p-3 text-body-sm text-navy">
      {state === 'working' ? 'Adding your credit…' : 'Credit added.'}
    </div>
  );
}
