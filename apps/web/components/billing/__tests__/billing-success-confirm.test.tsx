import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { act, render, screen, waitFor } from '@testing-library/react';

const replace = vi.fn();
vi.mock('next/navigation', () => ({ useRouter: () => ({ replace }) }));
const captureMessage = vi.fn();
vi.mock('@sentry/nextjs', () => ({ captureMessage: (...a: unknown[]) => captureMessage(...a) }));

const fetchMock = vi.fn();

import { BillingSuccessConfirm } from '../billing-success-confirm';

beforeEach(() => {
  vi.clearAllMocks();
  globalThis.fetch = fetchMock as never;
});
afterEach(() => {
  vi.useRealTimers();
});

function json(status: number, body: unknown) {
  return { ok: status < 400, status, json: () => Promise.resolve(body) };
}

describe('<BillingSuccessConfirm>', () => {
  it('applies the checkout session server-side FIRST, then polls the lock and routes to the dashboard', async () => {
    fetchMock
      .mockResolvedValueOnce(json(200, { ok: true, data: { applied: true } }))
      .mockResolvedValueOnce(json(200, { ok: true, data: { locked: false } }));
    render(<BillingSuccessConfirm charged checkoutSessionId="cs_test_123" />);

    await waitFor(() => expect(replace).toHaveBeenCalledWith('/dashboard'));
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/billing/confirm-checkout');
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({
      method: 'POST',
      body: JSON.stringify({ session_id: 'cs_test_123' }),
    });
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/billing/status');
  });

  it('still routes on the poll when the confirm fails — the webhook is the other path', async () => {
    fetchMock
      .mockResolvedValueOnce(json(500, { ok: false, error: { message: 'boom' } }))
      .mockResolvedValueOnce(json(200, { ok: true, data: { locked: false } }));
    render(<BillingSuccessConfirm checkoutSessionId="cs_test_123" />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/dashboard'));
  });

  it('after the poll cap it shows the stuck state (no dashboard link — that would loop) and reports it', async () => {
    vi.useFakeTimers();
    fetchMock.mockResolvedValue(json(200, { ok: true, data: { locked: true } }));
    render(<BillingSuccessConfirm charged />);
    // 12 polls at 1.5s spacing.
    for (let i = 0; i < 12; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });
    }
    expect(replace).not.toHaveBeenCalled();
    expect(screen.getByText(/still finalizing your account/i)).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Check again' })).toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /dashboard/i })).not.toBeInTheDocument();
    expect(captureMessage).toHaveBeenCalledWith(
      expect.stringMatching(/still locked/),
      expect.objectContaining({ level: 'error' }),
    );
  });

  it('surfaces the confirm route’s own refusal in the stuck state (e.g. a replayed, no-longer-current session)', async () => {
    vi.useFakeTimers();
    fetchMock
      .mockResolvedValueOnce(
        json(409, { ok: false, error: { message: 'That checkout is no longer current' } }),
      )
      .mockResolvedValue(json(200, { ok: true, data: { locked: true } }));
    render(<BillingSuccessConfirm charged checkoutSessionId="cs_old" />);
    for (let i = 0; i < 12; i++) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });
    }
    expect(screen.getByText(/That checkout is no longer current/)).toBeInTheDocument();
  });

  it('still asks the server to recover when no session id was carried', async () => {
    // PM-428: this used to skip the confirm entirely, so an org whose return URL
    // lost the session id AND whose webhook never arrived had nothing that could
    // ever unlock it. The confirm route recovers from the customer's own live
    // subscription, so the call must go out with an empty body.
    fetchMock
      .mockResolvedValueOnce(json(200, { ok: true, data: { applied: true, recovered: true } }))
      .mockResolvedValueOnce(json(200, { ok: true, data: { locked: false } }));
    render(<BillingSuccessConfirm />);
    await waitFor(() => expect(replace).toHaveBeenCalledWith('/dashboard'));
    expect(fetchMock.mock.calls[0]?.[0]).toBe('/api/billing/confirm-checkout');
    expect(fetchMock.mock.calls[0]?.[1]?.body).toBe('{}');
    expect(fetchMock.mock.calls[1]?.[0]).toBe('/api/billing/status');
    expect(screen.getByText(/Taking you to your dashboard/i)).toBeInTheDocument();
  });

  it('surfaces a network failure instead of claiming it is still finalizing', async () => {
    // The catch used to swallow the error, so the stuck screen said "we're still
    // finalizing your account" when in fact the confirm never reached us.
    vi.useFakeTimers();
    fetchMock.mockReset();
    fetchMock.mockImplementation((url: string) =>
      url === '/api/billing/confirm-checkout'
        ? Promise.reject(new Error('offline'))
        : Promise.resolve(json(200, { ok: true, data: { locked: true } })),
    );
    render(<BillingSuccessConfirm checkoutSessionId="cs_test_1" />);
    for (let i = 0; i < 12; i += 1) {
      await act(async () => {
        await vi.advanceTimersByTimeAsync(1500);
      });
    }
    expect(screen.getByText(/could not reach ProcureMate/i)).toBeInTheDocument();
  });
});
