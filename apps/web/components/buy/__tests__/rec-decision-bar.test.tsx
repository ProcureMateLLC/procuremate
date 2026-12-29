import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { RecDecisionBar } from '../rec-decision-bar';
import type { RecDecisionModel } from '@/lib/buy/rec-decision';

const refreshMock = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: refreshMock }),
}));

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  refreshMock.mockReset();
  globalThis.fetch = fetchMock as never;
});

const model: RecDecisionModel = {
  recId: 'rec-1',
  primaryAction: 'Approve',
  why: 'Uline is $1.10/unit cheaper than your current vendor.',
  savingsLine: 'Saves about $1,240/yr',
};

function renderBar(over: Partial<RecDecisionModel> = {}, canDecide = true) {
  return render(
    <RecDecisionBar
      model={{ ...model, ...over }}
      itemId="item-1"
      displayName="Nitrile Gloves"
      canDecide={canDecide}
    />,
  );
}

describe('RecDecisionBar', () => {
  it('shows the verdict, price signal, reasoning and savings', () => {
    renderBar();
    expect(screen.queryByText('Buy now')).toBeNull();
    expect(screen.queryByText('Good price · 11% below last paid')).toBeNull();
    expect(screen.getByText(/cheaper than your current vendor/)).toBeTruthy();
    expect(screen.getByText('Saves about $1,240/yr')).toBeTruthy();
  });

  it('Approve posts to the accept route and refreshes', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200 });
    renderBar();
    fireEvent.click(screen.getByRole('button', { name: 'Approve buying Nitrile Gloves' }));
    await waitFor(() => expect(refreshMock).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/recommendations/rec-1/accept',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('Not now posts to the dismiss route and refreshes', async () => {
    fetchMock.mockResolvedValue({ ok: true, status: 200 });
    renderBar();
    fireEvent.click(
      screen.getByRole('button', { name: 'Dismiss the recommendation for Nitrile Gloves' }),
    );
    await waitFor(() => expect(refreshMock).toHaveBeenCalled());
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/recommendations/rec-1/dismiss',
      expect.objectContaining({ method: 'POST' }),
    );
  });

  it('explains a role denial instead of silently failing', async () => {
    fetchMock.mockResolvedValue({ ok: false, status: 403 });
    renderBar();
    fireEvent.click(screen.getByRole('button', { name: 'Approve buying Nitrile Gloves' }));
    expect(await screen.findByText("Your role can't approve purchases")).toBeTruthy();
    expect(refreshMock).not.toHaveBeenCalled();
  });

  it('surfaces a network failure rather than reporting success', async () => {
    fetchMock.mockRejectedValue(new Error('offline'));
    renderBar();
    fireEvent.click(screen.getByRole('button', { name: 'Approve buying Nitrile Gloves' }));
    expect(await screen.findByText('Network error — try again')).toBeTruthy();
    expect(refreshMock).not.toHaveBeenCalled();
  });

  it('offers a Review link to the item when the verdict needs a human', () => {
    renderBar({ primaryAction: 'Review' });
    const link = screen.getByRole('link', { name: 'Review' });
    expect(link.getAttribute('href')).toBe('/inventory/item-1');
    // Approve stays available beside it — Review is context, not a dead end.
    expect(screen.getByRole('button', { name: 'Approve buying Nitrile Gloves' })).toBeTruthy();
  });

  it('renders without optional context', () => {
    renderBar({ why: null, savingsLine: null });
    expect(screen.getByRole('button', { name: 'Approve buying Nitrile Gloves' })).toBeTruthy();
  });

  // Staff lost `recommendation.act` in 20260728012910 and the RPC enforces it,
  // so rendering the buttons would mean a click, a spinner, and a 403. Hide the
  // actions and say who does own the decision.
  describe('when the user cannot decide (staff)', () => {
    it('hides Approve and Not now', () => {
      renderBar({}, false);
      expect(screen.queryByRole('button', { name: 'Approve buying Nitrile Gloves' })).toBeNull();
      expect(
        screen.queryByRole('button', { name: 'Dismiss the recommendation for Nitrile Gloves' }),
      ).toBeNull();
    });

    it('still shows the reasoning — the rec is readable, just not actionable', () => {
      renderBar({}, false);
      expect(screen.queryByText('Buy now')).toBeNull();
      expect(screen.getByText('Saves about $1,240/yr')).toBeTruthy();
    });

    it('names who can approve instead of leaving a dead end', () => {
      renderBar({}, false);
      expect(screen.getByText('An owner or manager approves purchases')).toBeTruthy();
    });

    it('keeps a Review link so there is still somewhere to go', () => {
      renderBar({}, false);
      expect(screen.getByRole('link', { name: 'Review' }).getAttribute('href')).toBe(
        '/inventory/item-1',
      );
    });

    it('never fires the decision request', () => {
      renderBar({}, false);
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
