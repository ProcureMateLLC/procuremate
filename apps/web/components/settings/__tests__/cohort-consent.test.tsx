import { beforeEach, describe, expect, it, vi } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { renderToString } from 'react-dom/server';
import { CohortConsent } from '../cohort-consent';
import { COHORT_POLICY } from '@/lib/buy/cohort';
const initial = {
  organizationId: '00000000-0000-4000-8000-000000000001',
  revision: 0,
  optedIn: false,
  policyVersion: COHORT_POLICY as typeof COHORT_POLICY,
  updatedAt: null,
};
const fetchMock = vi.fn();
beforeEach(() => {
  vi.resetAllMocks();
  vi.stubGlobal('fetch', fetchMock);
});
describe('explicit own-organization permission', () => {
  it('keeps server-rendered permission controls disabled until their handlers arrive', () => {
    for (const consent of [initial, { ...initial, optedIn: true }, null]) {
      const html = document.createElement('div');
      html.innerHTML = renderToString(<CohortConsent initial={consent} />);
      const controls = html.querySelectorAll('input,button');
      expect(controls.length).toBeGreaterThan(0);
      controls.forEach((control) => expect(control).toBeDisabled());
    }
  });

  it('starts off, requires consent and tells the truth about serving', async () => {
    fetchMock.mockResolvedValue(
      new Response(
        JSON.stringify({ ok: true, data: { consent: { ...initial, optedIn: true, revision: 1 } } }),
      ),
    );
    render(<CohortConsent initial={initial} />);
    expect(screen.getByRole('button', { name: 'Save permission' })).toBeDisabled();
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Save permission' }));
    await screen.findByRole('button', { name: 'Withdraw permission' });
    expect(screen.getByRole('status')).toHaveTextContent('remain off');
    expect(fetchMock).toHaveBeenCalledWith('/api/buy/cohort-consent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        action: 'opt_in',
        expectedRevision: 0,
        policyVersion: COHORT_POLICY,
        consent: true,
      }),
    });
  });
  it('withdraws without stale revisions and does not claim success after failure', async () => {
    fetchMock
      .mockResolvedValueOnce(new Response(null, { status: 503 }))
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ ok: true, data: { consent: initial } })),
      );
    render(<CohortConsent initial={{ ...initial, optedIn: true, revision: 9 }} />);
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw permission' }));
    await screen.findByText('Could not save your choice. Try again.');
    fireEvent.click(screen.getByRole('button', { name: 'Withdraw permission' }));
    await waitFor(() =>
      expect(screen.getByRole('status')).toHaveTextContent('Permission withdrawn'),
    );
    expect(fetchMock).toHaveBeenLastCalledWith('/api/buy/cohort-consent', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ action: 'withdraw' }),
    });
  });
  it('keeps withdrawal available when the initial read fails', () => {
    render(<CohortConsent initial={null} />);
    expect(screen.queryByRole('checkbox')).toBeNull();
    expect(screen.getByRole('button', { name: 'Withdraw permission' })).toBeEnabled();
  });
});
