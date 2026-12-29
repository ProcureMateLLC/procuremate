'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { loadStripe, type Stripe } from '@stripe/stripe-js';
import { EmbeddedCheckoutProvider, EmbeddedCheckout } from '@stripe/react-stripe-js';
import * as Sentry from '@sentry/nextjs';
import type { BillingPlanId } from '@/lib/billing/pricing';
import { AUTO_RENEWAL_DISCLOSURE_VERSION } from '@/lib/billing/disclosure';

// Mirrors the lib/api/respond.ts envelope: a success carries `data`, a failure
// carries `error` — never both. Discriminating on `ok` lets the compiler narrow
// to the right arm instead of guarding optional fields by hand.
type ApiResult<T> = { ok: true; data: T } | { ok: false; error: { message: string } };

let _stripePromise: Promise<Stripe | null> | null = null;

function stripePromise(): Promise<Stripe | null> {
  if (_stripePromise) return _stripePromise;
  const pk = process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
  if (!pk) {
    _stripePromise = Promise.resolve(null);
    return _stripePromise;
  }
  _stripePromise = loadStripe(pk);
  return _stripePromise;
}

// Drop the cached (possibly REJECTED) promise so a retry re-attempts loading
// Stripe.js. Without this, one transient js.stripe.com failure would stick for
// the whole page session — every retry reusing the same rejected promise.
function resetStripePromise(): void {
  _stripePromise = null;
}

/**
 * Embedded Stripe Checkout. Mounts the payment form inline so the user pays
 * without leaving the app. After successful payment Stripe redirects to the
 * `return_url` from the server (which routes to /billing/success); the success
 * page applies the session (`/api/billing/confirm-checkout`, the same apply the
 * webhook runs) so the workspace unlocks — `trialing` if the trial is still
 * running, `active` if it had lapsed and the card was charged now.
 *
 * The in-page form has TWO ways to fail, and both auto-forward to the hosted
 * fallback (a redirect to checkout.stripe.com that loads no third-party script on
 * our origin) rather than dead-ending the user:
 *  - js.stripe.com doesn't load — ad-blockers, VPNs, corporate/ISP proxies (503 on
 *    the cross-site script) — silently, leaving a blank modal.
 *  - our own /api/stripe/checkout can't create the EMBEDDED session (2026-08-16:
 *    a Stripe API-version bump retired the `ui_mode` value we sent, so every
 *    checkout surface showed a raw error and no card form). The hosted session is
 *    a separate create, so it usually still works — and it's Stripe's page anyway.
 * The fallback is internal so both the settings modal (client) and the
 * /billing/locked page (server component, which can't pass a function prop) get
 * it for free.
 *
 * Mount it through <CheckoutWithConsent>, never directly. `consentAccepted` is
 * typed as the literal `true` rather than `boolean` so that mounting this
 * somewhere new is a deliberate act visible in review — it stops a refactor
 * wiring it up to a state variable, but it is a speed bump, not an invariant: a
 * caller can always just type `true`. The ENFORCEABLE half is server-side, where
 * /api/stripe/checkout rejects any body without `acceptedDisclosure: true`.
 * Both requests below carry it, because the auto-forward path opens a real
 * checkout too.
 */
export function EmbeddedCheckoutPanel({
  consentAccepted: _consentAccepted,
  plan = 'starter',
  extraCameras = 0,
}: {
  consentAccepted: true;
  plan?: BillingPlanId;
  extraCameras?: number;
}) {
  const [error, setError] = useState<string | null>(null);
  // Computed at render (NEXT_PUBLIC vars are inlined at build). Without the
  // publishable key the in-page form can't exist, but HOSTED checkout needs only
  // the server key — so start in the inline-failed state and forward, rather than
  // dead-ending the user on a config message. Seeding the state (not an effect)
  // means the EmbeddedCheckoutProvider is never mounted with a null Stripe.
  const missingPk = !process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
  // The in-page form can't be shown (Stripe.js failed to load, or the server
  // couldn't create the embedded session) → route to hosted checkout.
  const [inlineFailed, setInlineFailed] = useState(missingPk);
  const [hostedBusy, setHostedBusy] = useState(false);
  // Bumping this re-runs the load effect and remounts the provider on retry.
  const [attempt, setAttempt] = useState(0);
  // Guards the one-time auto-forward to hosted checkout when the embedded form
  // can't load — so we don't re-fire it on every re-render.
  const autoForwarded = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  // Independently await the Stripe.js load: EmbeddedCheckoutProvider (as of
  // @stripe/react-stripe-js v6) swallows a rejected `stripe` promise and just
  // renders nothing, so this is the only way to turn "blank modal" into a
  // visible, actionable state.
  useEffect(() => {
    if (missingPk) {
      // The hosted forward keeps the user moving, but a missing publishable key
      // is a deployment fault every user would silently hit — report it.
      Sentry.captureMessage(
        'NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY is not set — forwarding to hosted checkout',
        'error',
      );
      return;
    }
    let alive = true;
    // Some blockers DROP the js.stripe.com request rather than erroring it, so
    // the load promise never settles and the script's onerror never fires. Fail
    // after a timeout so the user still gets forwarded to the fallback instead
    // of a spinner forever.
    const timer = setTimeout(() => {
      if (alive) setInlineFailed(true);
    }, 12_000);
    stripePromise().then(
      (s) => {
        if (!alive) return;
        clearTimeout(timer);
        // A null Stripe (or a slow load resolving after the timeout) can't mount the
        // form; only ever ESCALATE here — never clear a failure the server set.
        if (!s) setInlineFailed(true);
      },
      () => {
        if (!alive) return;
        clearTimeout(timer);
        setInlineFailed(true);
      },
    );
    return () => {
      alive = false;
      clearTimeout(timer);
    };
  }, [missingPk, attempt]);

  const fetchClientSecret = useCallback(async (): Promise<string> => {
    try {
      const res = await fetch('/api/stripe/checkout', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: 'embedded',
          acceptedDisclosure: true,
          disclosureVersion: AUTO_RENEWAL_DISCLOSURE_VERSION,
          plan,
          extraCameras,
        }),
      });
      // Parse defensively: a gateway/proxy 5xx returns an HTML body, so res.json()
      // would throw — and that throw, swallowed by EmbeddedCheckoutProvider, would
      // blank the modal with no message. Treat an unparseable/failed body as an
      // error we surface, not one we hide.
      const body = (await res.json().catch(() => null)) as ApiResult<{
        clientSecret: string;
      }> | null;
      if (!res.ok || !body || !body.ok || !body.data.clientSecret) {
        throw new Error(body && !body.ok ? body.error.message : 'Could not start checkout.');
      }
      return body.data.clientSecret;
    } catch (err) {
      // Whether the server refused (4xx/5xx — logged server-side with the real
      // Stripe error) or the fetch itself rejected (offline / DNS / CORS), the
      // in-page form cannot appear: EmbeddedCheckoutProvider swallows the rejection
      // and renders nothing. Don't show the failure — forward to hosted checkout,
      // which is a separate session create on Stripe's own page. Only if THAT fails
      // does the user see an error (from openHosted).
      console.error('embedded checkout session failed — forwarding to hosted checkout', err);
      setInlineFailed(true);
      throw err;
    }
  }, [plan, extraCameras]);

  // Hosted "add a card" checkout: a full redirect to checkout.stripe.com — the
  // robust path when js.stripe.com is blocked in this browser.
  const openHosted = useCallback(async () => {
    setHostedBusy(true);
    setError(null);
    try {
      const res = await fetch('/api/stripe/checkout', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          mode: 'hosted',
          acceptedDisclosure: true,
          disclosureVersion: AUTO_RENEWAL_DISCLOSURE_VERSION,
          plan,
          extraCameras,
        }),
      });
      // Changing the plan or withdrawing consent unmounts this panel. A late
      // response must not redirect the user into the previous selection.
      if (!mounted.current) return;
      const body = (await res.json().catch(() => null)) as ApiResult<{ url: string }> | null;
      if (!mounted.current) return;
      if (!res.ok || !body || !body.ok || !body.data.url) {
        setError(body && !body.ok ? body.error.message : 'Could not open Stripe checkout.');
        setHostedBusy(false);
        return;
      }
      window.location.href = body.data.url;
    } catch (err) {
      // A genuine fetch reject (offline / DNS / CORS). Distinct from a server
      // error, which took the res.ok-false branch above with its real message.
      if (!mounted.current) return;
      console.error('hosted checkout request failed', err);
      setError('Couldn’t reach Stripe checkout — check your connection and try again.');
      setHostedBusy(false);
    }
  }, [plan, extraCameras]);

  // When the in-page form can't load (js.stripe.com blocked on this browser/
  // network — common on mobile Safari content-blockers and in-app webviews),
  // don't dead-end the user with an alarming error and a choice. Forward them
  // straight to Stripe's hosted checkout — one tap total from "Add a card".
  // Only if the hosted redirect itself fails do we fall back to a manual screen.
  useEffect(() => {
    if (inlineFailed && !error && !autoForwarded.current) {
      autoForwarded.current = true;
      void openHosted();
    }
  }, [inlineFailed, error, openHosted]);

  function retry() {
    resetStripePromise();
    setInlineFailed(missingPk);
    setError(null);
    autoForwarded.current = false;
    setAttempt((n) => n + 1);
  }

  // The in-page form can't be shown (Stripe.js didn't load, or the server couldn't
  // create the embedded session). We auto-forward to hosted checkout; until that
  // request errors, show a calm status line — no alarm, no choice to make.
  if (inlineFailed) {
    if (!error) {
      return (
        <div role="status" style={{ color: 'var(--pm-ink-3)', fontSize: 13, lineHeight: 1.5 }}>
          Taking you to Stripe’s secure checkout…
        </div>
      );
    }
    // The hosted redirect itself failed — this is the user's last escape hatch,
    // so surface the real error and offer to retry the redirect or reload the
    // in-page form.
    return (
      <div style={{ display: 'grid', gap: 12 }}>
        <div role="alert" style={{ color: 'var(--pm-err)', fontSize: 13, lineHeight: 1.5 }}>
          {error}
        </div>
        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap' }}>
          <button
            type="button"
            className="pm-btn is-primary"
            disabled={hostedBusy}
            onClick={() => void openHosted()}
          >
            {hostedBusy ? 'Opening…' : 'Try secure checkout again →'}
          </button>
          <button type="button" className="pm-btn" onClick={retry}>
            Reload the card form
          </button>
        </div>
      </div>
    );
  }

  return (
    <div>
      {error && (
        <div role="alert" style={{ color: 'var(--pm-err)', fontSize: 13, marginBottom: 12 }}>
          {error}
        </div>
      )}
      <EmbeddedCheckoutProvider
        key={attempt}
        stripe={stripePromise()}
        options={{ fetchClientSecret }}
      >
        <EmbeddedCheckout />
      </EmbeddedCheckoutProvider>
      <div
        style={{
          marginTop: 12,
          display: 'flex',
          alignItems: 'center',
          gap: 12,
          flexWrap: 'wrap',
        }}
      >
        <button
          type="button"
          onClick={() => void openHosted()}
          disabled={hostedBusy}
          style={{
            background: 'transparent',
            border: 'none',
            color: 'var(--pm-aqua-deep)',
            fontSize: 13,
            cursor: 'pointer',
            padding: 0,
          }}
        >
          {hostedBusy ? 'Opening…' : 'Trouble loading? Open Stripe’s secure page →'}
        </button>
      </div>
    </div>
  );
}
