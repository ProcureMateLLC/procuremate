import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { AUTO_RENEWAL_DISCLOSURE_VERSION } from '@/lib/billing/disclosure';

const h = vi.hoisted(() => ({ refresh: vi.fn(), fetch: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: h.refresh }) }));

// Stand in for the real Stripe panel: we only care WHETHER it mounts, and
// mounting the real one would pull in Stripe.js.
vi.mock('@/components/billing/embedded-checkout-panel', () => ({
  EmbeddedCheckoutPanel: ({ plan, extraCameras }: { plan: string; extraCameras: number }) => (
    <div data-testid="payment-form" data-plan={plan} data-extra-cameras={extraCameras} />
  ),
}));

import { CheckoutWithConsent } from '../checkout-with-consent';
import type { DisclosureTiming } from '@/lib/billing/disclosure';

/** The ordinary signup case; the cases below are about the gate, not the copy. */
const TRIAL: DisclosureTiming = { kind: 'at_trial_end' };

const consentBox = () =>
  screen.getByRole('checkbox', { name: /renews automatically each month until I cancel/i });

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('fetch', h.fetch);
});
afterEach(() => vi.unstubAllGlobals());

describe('<CheckoutWithConsent>', () => {
  it('shows all five disclosed terms before any card can be entered', () => {
    render(<CheckoutWithConsent timing={{ kind: 'first_charge', date: 'July 30, 2026' }} />);
    expect(screen.getByText('What you pay')).toBeInTheDocument();
    expect(screen.getByText('It renews automatically')).toBeInTheDocument();
    expect(screen.getByText('How to cancel')).toBeInTheDocument();
    expect(screen.getByText('If your plan or cameras change')).toBeInTheDocument();
    expect(screen.getByText('60-day money-back guarantee')).toBeInTheDocument();
    expect(screen.getByText(/starting July 30, 2026/)).toBeInTheDocument();
  });

  // The legal crux: a pre-ticked box is not consent under the FTC negative-option
  // rule. If this ever starts passing with `toBeChecked()`, the feature is void.
  it('starts with the agreement box UNCHECKED', () => {
    render(<CheckoutWithConsent timing={TRIAL} />);
    expect(consentBox()).not.toBeChecked();
  });

  it('does not mount the payment form until the box is ticked', () => {
    render(<CheckoutWithConsent timing={TRIAL} />);
    expect(screen.queryByTestId('payment-form')).not.toBeInTheDocument();
    expect(screen.getByText(/Tick the box above to continue/i)).toBeInTheDocument();
  });

  it('reveals the payment form once the customer agrees', async () => {
    render(<CheckoutWithConsent timing={TRIAL} />);
    fireEvent.click(consentBox());
    await waitFor(() => expect(screen.getByTestId('payment-form')).toBeInTheDocument());
  });

  it('keeps the terms on screen while the card is being entered', async () => {
    render(<CheckoutWithConsent timing={TRIAL} />);
    fireEvent.click(consentBox());
    await waitFor(() => expect(screen.getByTestId('payment-form')).toBeInTheDocument());
    // Conspicuous "at the moment of capture" means visible DURING capture, not
    // dismissed the instant it was acknowledged.
    expect(screen.getByText('It renews automatically')).toBeInTheDocument();
    expect(consentBox()).toBeChecked();
  });

  // The bug this prop shape was changed to prevent: /billing/locked exists
  // BECAUSE the trial ended, so a first charge promised "when your free trial
  // ends" is a false statement in the sentence the box below binds them to.
  it('tells a post-trial customer the charge happens today', () => {
    render(<CheckoutWithConsent timing={{ kind: 'immediate' }} />);
    expect(screen.getByText(/starting today/)).toBeInTheDocument();
    expect(screen.queryByText(/free trial/)).not.toBeInTheDocument();
  });

  it('lets the customer back out again, which un-mounts the form', async () => {
    render(<CheckoutWithConsent timing={TRIAL} />);
    fireEvent.click(consentBox());
    await waitFor(() => expect(screen.getByTestId('payment-form')).toBeInTheDocument());
    fireEvent.click(consentBox());
    await waitFor(() => expect(screen.queryByTestId('payment-form')).not.toBeInTheDocument());
  });

  it('resets consent after a plan change and passes the selected Pro total to checkout', async () => {
    render(<CheckoutWithConsent timing={TRIAL} />);
    fireEvent.click(consentBox());
    await screen.findByTestId('payment-form');
    fireEvent.change(screen.getByRole('combobox', { name: 'Plan' }), { target: { value: 'pro' } });
    expect(consentBox()).not.toBeChecked();
    expect(screen.queryByTestId('payment-form')).not.toBeInTheDocument();
    expect(screen.getByText('$500/month')).toBeInTheDocument();

    fireEvent.change(screen.getByRole('spinbutton', { name: 'Additional cameras' }), {
      target: { value: '2' },
    });
    expect(screen.getByText('$700/month')).toBeInTheDocument();
    fireEvent.click(consentBox());
    const payment = await screen.findByTestId('payment-form');
    expect(payment).toHaveAttribute('data-plan', 'pro');
    expect(payment).toHaveAttribute('data-extra-cameras', '2');

    fireEvent.change(screen.getByRole('spinbutton', { name: 'Additional cameras' }), {
      target: { value: '3' },
    });
    expect(consentBox()).not.toBeChecked();
    expect(screen.queryByTestId('payment-form')).not.toBeInTheDocument();
    expect(screen.getByText('$800/month')).toBeInTheDocument();
  });

  it('requires current consent before an existing subscription change is submitted', async () => {
    h.fetch.mockResolvedValue(new Response(JSON.stringify({ ok: true }), { status: 200 }));
    render(<CheckoutWithConsent timing={{ kind: 'ongoing' }} initialPlan="pro" changeExisting />);
    expect(screen.queryByRole('button', { name: 'Confirm plan change' })).not.toBeInTheDocument();
    expect(h.fetch).not.toHaveBeenCalled();
    fireEvent.click(consentBox());
    fireEvent.change(screen.getByRole('spinbutton', { name: 'Additional cameras' }), {
      target: { value: '1' },
    });
    expect(screen.queryByRole('button', { name: 'Confirm plan change' })).not.toBeInTheDocument();
    fireEvent.click(consentBox());
    fireEvent.click(screen.getByRole('button', { name: 'Confirm plan change' }));
    await waitFor(() =>
      expect(h.fetch).toHaveBeenCalledWith(
        '/api/billing/plan',
        expect.objectContaining({
          method: 'POST',
          body: JSON.stringify({
            plan: 'pro',
            extraCameras: 1,
            acceptedDisclosure: true,
            disclosureVersion: AUTO_RENEWAL_DISCLOSURE_VERSION,
          }),
        }),
      ),
    );
    expect(
      await screen.findByText('Plan updated. Your new monthly price starts at your next renewal.'),
    ).toBeInTheDocument();
    expect(consentBox()).not.toBeChecked();
    expect(h.refresh).toHaveBeenCalledOnce();
    expect(screen.queryByTestId('payment-form')).not.toBeInTheDocument();
  });
});
