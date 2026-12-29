import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor, act } from '@testing-library/react';
import { useEffect, type ReactNode } from 'react';
import { AUTO_RENEWAL_DISCLOSURE_VERSION } from '@/lib/billing/disclosure';
import type { BillingPlanId } from '@/lib/billing/pricing';

const { loadStripeMock } = vi.hoisted(() => ({ loadStripeMock: vi.fn() }));
vi.mock('@stripe/stripe-js', () => ({ loadStripe: loadStripeMock }));
// Nothing here asserts on Sentry — the mock exists so the panel's first dynamic
// import doesn't evaluate the real @sentry/nextjs graph (~0.6s warm, several
// seconds under full-suite CPU load) inside the first test's 5s timeout budget.
vi.mock('@sentry/nextjs', () => ({ captureMessage: vi.fn() }));
vi.mock('@stripe/react-stripe-js', () => ({
  // Like the real provider: once Stripe.js has loaded, asks for the client secret
  // and swallows a rejection (renders nothing) — the panel must turn that into a
  // fallback. If Stripe.js never loads, the secret is never requested.
  EmbeddedCheckoutProvider: ({
    children,
    stripe,
    options,
  }: {
    children: ReactNode;
    stripe: Promise<unknown>;
    options: { fetchClientSecret: () => Promise<string> };
  }) => {
    useEffect(() => {
      void stripe
        .then(
          (s) => (s ? options.fetchClientSecret() : undefined),
          () => undefined,
        )
        .catch(() => undefined);
    }, [stripe, options]);
    return <>{children}</>;
  },
  EmbeddedCheckout: () => <div data-testid="embedded-checkout" />,
}));

const fetchMock = vi.fn();

beforeEach(() => {
  vi.resetModules();
  process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY = 'pk_test_x';
  loadStripeMock.mockReset();
  fetchMock.mockReset();
  globalThis.fetch = fetchMock as never;
});

afterEach(() => {
  delete process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
});

async function renderPanel(
  selection: { plan: BillingPlanId; extraCameras: number } = { plan: 'starter', extraCameras: 0 },
) {
  const { EmbeddedCheckoutPanel } = await import('../embedded-checkout-panel');
  // The panel is only reachable past the consent gate, so the type demands proof
  // of it — see <CheckoutWithConsent>, which is the only production caller.
  return render(<EmbeddedCheckoutPanel consentAccepted {...selection} />);
}

// Every checkout request carries the consent, including the auto-forward to
// hosted — otherwise the blocked-Stripe.js path would 422 at the server gate.
function checkoutBody(
  mode: 'hosted' | 'embedded',
  plan: BillingPlanId = 'starter',
  extraCameras = 0,
) {
  return JSON.stringify({
    mode,
    acceptedDisclosure: true,
    disclosureVersion: AUTO_RENEWAL_DISCLOSURE_VERSION,
    plan,
    extraCameras,
  });
}
const HOSTED_BODY = checkoutBody('hosted');
const EMBEDDED_BODY = checkoutBody('embedded');

// The embedded-mode POST answered successfully with a client secret.
function embeddedOk() {
  return {
    ok: true,
    json: () => Promise.resolve({ ok: true, data: { clientSecret: 'cs_test_secret' } }),
  };
}

describe('<EmbeddedCheckoutPanel>', () => {
  it('ignores a hosted response after consent is withdrawn or the selected plan changes', async () => {
    delete process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
    let resolve: (value: unknown) => void = () => undefined;
    fetchMock.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const json = vi
      .fn()
      .mockResolvedValue({ ok: true, data: { url: 'https://checkout.stripe.com/old-plan' } });
    const { unmount } = await renderPanel({ plan: 'pro', extraCameras: 2 });
    await waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    unmount();
    await act(() => {
      resolve({ ok: true, json });
      return Promise.resolve();
    });
    expect(json).not.toHaveBeenCalled();
  });
  it('preserves the selected Pro camera allowance and consent in both checkout modes', async () => {
    loadStripeMock.mockResolvedValue({});
    fetchMock.mockResolvedValueOnce(embeddedOk()).mockResolvedValueOnce({
      ok: false,
      json: () => Promise.resolve({ ok: false, error: { message: 'Hosted checkout unavailable' } }),
    });
    await renderPanel({ plan: 'pro', extraCameras: 2 });
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/stripe/checkout',
        expect.objectContaining({ body: checkoutBody('embedded', 'pro', 2) }),
      ),
    );
    fireEvent.click(screen.getByRole('button', { name: /Trouble loading/ }));
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/stripe/checkout',
        expect.objectContaining({ body: checkoutBody('hosted', 'pro', 2) }),
      ),
    );
    await screen.findByRole('alert');
  });
  it('mounts the in-page form when Stripe.js loads and the embedded session is created', async () => {
    loadStripeMock.mockResolvedValue({});
    fetchMock.mockResolvedValueOnce(embeddedOk());
    await renderPanel();

    expect(await screen.findByTestId('embedded-checkout')).toBeInTheDocument();
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/stripe/checkout',
        expect.objectContaining({ method: 'POST', body: EMBEDDED_BODY }),
      ),
    );
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });

  it('auto-forwards to hosted checkout when the SERVER cannot create the embedded session (never shows a dead form)', async () => {
    // The 2026-08-16 outage: Stripe.js loaded fine, but /api/stripe/checkout 500'd
    // (retired `ui_mode` value). Before this the raw Stripe error was rendered with
    // no card form under it — a dead end on the paywall.
    loadStripeMock.mockResolvedValue({});
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        json: () =>
          Promise.resolve({
            ok: false,
            error: { message: 'The ui_mode value `embedded` is no longer supported.' },
          }),
      })
      .mockResolvedValueOnce({
        ok: true,
        json: () => Promise.resolve({ ok: true, data: { url: 'https://checkout.stripe.com/c/x' } }),
      });
    await renderPanel();

    expect(await screen.findByText(/Taking you to Stripe.s secure checkout/i)).toBeInTheDocument();
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/stripe/checkout',
        expect.objectContaining({ method: 'POST', body: HOSTED_BODY }),
      ),
    );
    // The embedded failure is NOT surfaced as an alert — the user is simply routed on.
    expect(screen.queryByText(/no longer supported/i)).not.toBeInTheDocument();
  });

  it('shows the hosted error + retry only when BOTH the embedded session and the hosted redirect fail', async () => {
    loadStripeMock.mockResolvedValue({});
    fetchMock
      .mockResolvedValueOnce({
        ok: false,
        json: () => Promise.resolve({ ok: false, error: { message: 'embedded broke' } }),
      })
      .mockResolvedValueOnce({
        ok: false,
        json: () => Promise.resolve({ ok: false, error: { message: 'hosted broke too' } }),
      });
    await renderPanel();

    expect(await screen.findByText('hosted broke too')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Try secure checkout again/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Reload the card form/i })).toBeInTheDocument();
  });

  it('forwards to hosted checkout when the publishable key is missing (hosted needs only the server key)', async () => {
    delete process.env.NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY;
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ ok: true, data: { url: 'https://checkout.stripe.com/c/x' } }),
    });
    await renderPanel();

    expect(await screen.findByText(/Taking you to Stripe.s secure checkout/i)).toBeInTheDocument();
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/stripe/checkout',
        expect.objectContaining({ method: 'POST', body: HOSTED_BODY }),
      ),
    );
    // Never a config message aimed at the user, never a form mounted without Stripe.
    expect(screen.queryByText(/publishable key/i)).not.toBeInTheDocument();
    expect(loadStripeMock).not.toHaveBeenCalled();
  });

  it('auto-forwards to Stripe hosted checkout (no click) when the in-page form cannot load', async () => {
    loadStripeMock.mockRejectedValue(new Error('Failed to load Stripe.js'));
    fetchMock.mockResolvedValueOnce({
      ok: true,
      json: () => Promise.resolve({ ok: true, data: { url: 'https://checkout.stripe.com/c/x' } }),
    });
    await renderPanel();

    expect(await screen.findByText(/Taking you to Stripe.s secure checkout/i)).toBeInTheDocument();
    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/stripe/checkout',
        expect.objectContaining({ method: 'POST', body: HOSTED_BODY }),
      ),
    );
    expect(screen.queryByText(/secure payment form/i)).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /Try again/i })).not.toBeInTheDocument();
  });

  it('falls back to a manual screen ONLY after the auto hosted redirect itself fails', async () => {
    loadStripeMock.mockRejectedValue(new Error('boom'));
    fetchMock.mockResolvedValueOnce({
      ok: false,
      json: () =>
        Promise.resolve({ ok: false, error: { message: 'Could not open Stripe checkout.' } }),
    });
    await renderPanel();

    await waitFor(() =>
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/stripe/checkout',
        expect.objectContaining({ method: 'POST', body: HOSTED_BODY }),
      ),
    );
    expect(await screen.findByText('Could not open Stripe checkout.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Try secure checkout again/i })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: /Reload the card form/i })).toBeInTheDocument();
  });

  it('Reload the card form re-attempts loadStripe (the cached rejected promise is reset)', async () => {
    loadStripeMock.mockRejectedValueOnce(new Error('boom')).mockResolvedValueOnce({});
    fetchMock.mockResolvedValueOnce({
      ok: false,
      json: () => Promise.resolve({ ok: false, error: { message: 'hosted failed' } }),
    });
    await renderPanel();

    await screen.findByText('hosted failed');
    expect(loadStripeMock).toHaveBeenCalledTimes(1);

    fireEvent.click(screen.getByRole('button', { name: /Reload the card form/i }));

    await waitFor(() => expect(loadStripeMock).toHaveBeenCalledTimes(2));
    await waitFor(() => expect(screen.queryByText('hosted failed')).not.toBeInTheDocument());
  });
});
