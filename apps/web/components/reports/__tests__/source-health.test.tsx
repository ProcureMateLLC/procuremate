import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { SourceHealthPanel } from '../source-health';
const refresh = vi.hoisted(() => vi.fn());
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
const source = {
  id: '00000000-0000-4000-8000-000000000001',
  provider: 'file' as const,
  purpose: 'purchasing' as const,
  status: 'active' as const,
  pending: 1,
  review: 2,
  failed: 1,
  lastSuccessAt: null,
  sourceEffectiveAt: null,
  lastErrorCode: 'provider_unavailable' as const,
};
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});
describe('source health', () => {
  it('shows an overdue capture separately from a connected account and an old business event', () => {
    render(
      <SourceHealthPanel
        sources={[
          {
            ...source,
            provider: 'gmail',
            lastSuccessAt: '2026-10-28T08:00:00Z',
            sourceEffectiveAt: '2020-01-01T00:00:00Z',
            lastErrorCode: null,
            poll: {
              version: 'source-health-poll-v1',
              sampledAt: '2026-10-28T10:00:00Z',
              nextAttemptAt: '2026-10-28T08:15:00Z',
              leaseUntil: null,
              retryStopped: false,
            },
          },
        ]}
      />,
    );
    expect(screen.getByText('Connected', { exact: true })).toBeVisible();
    expect(screen.getByText(/Capture overdue since/)).toBeVisible();
    expect(screen.getByRole('link', { name: 'Review capture settings' })).toHaveAttribute(
      'href',
      '/settings/purchasing',
    );
  });
  it('separates preparation and review waits while older timing remains unknown', () => {
    render(
      <SourceHealthPanel
        sources={[
          {
            ...source,
            timing: {
              version: 'source-health-timing-v1',
              sampledAt: '2026-10-28T10:10:00Z',
              oldestPendingAt: '2026-10-28T10:09:00Z',
              oldestReviewAt: '2026-10-28T10:05:00Z',
              unmeasuredReview: 1,
              latestCompletedAt: null,
              intakeToReadyMs: null,
              reviewToCompleteMs: null,
            },
          },
        ]}
      />,
    );
    expect(screen.getByText(/Oldest capture waiting since/)).toBeVisible();
    expect(screen.getByText(/Earliest measured review waiting since/)).toBeVisible();
    expect(screen.getByText(/1 older review has no measured start time/)).toBeVisible();
    expect(screen.getByText(/Provider delivery time is not measured/)).toBeVisible();
    expect(screen.queryByText(/0 ms/)).not.toBeInTheDocument();
  });
  it('keeps failures, review and unknown capture dates distinct', () => {
    render(<SourceHealthPanel sources={[source]} />);
    expect(screen.getByText(/1 pending · 2 awaiting review · 1 failed/)).toBeVisible();
    expect(screen.getByText(/Last successful capture: None yet/)).toBeVisible();
    expect(screen.getByRole('button', { name: 'Retry failed capture' })).toBeVisible();
    expect(screen.getByText(/do not establish complete company spending or payment/)).toBeVisible();
  });
  it('persists a user action and refreshes actual health', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValue({ ok: true, json: () => Promise.resolve({ ok: true }) });
    vi.stubGlobal('fetch', fetch);
    render(<SourceHealthPanel sources={[source]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
    expect(fetch).toHaveBeenCalledWith(
      `/api/buy/sources/${source.id}`,
      expect.objectContaining({ body: '{"action":"pause"}' }),
    );
  });
  it('never renders a failed health query as an empty/healthy source list', () => {
    render(<SourceHealthPanel sources={[]} unavailable />);
    expect(screen.getByRole('alert')).toHaveTextContent('Source health could not be loaded');
    expect(screen.queryByText(/No sources connected/)).toBeNull();
  });
});
