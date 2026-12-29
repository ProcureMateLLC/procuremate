import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen, fireEvent, waitFor } from '@testing-library/react';
import { OptimizationModeSelect } from '../optimization-mode-select';

const refreshMock = vi.fn();
vi.mock('next/navigation', () => ({
  useRouter: () => ({ refresh: refreshMock }),
}));

const fetchMock = vi.fn();
beforeEach(() => {
  fetchMock.mockReset();
  refreshMock.mockReset();
  globalThis.fetch = fetchMock as never;
});

describe('<OptimizationModeSelect>', () => {
  it('selecting Cheapest posts to /api/org-settings', async () => {
    fetchMock.mockResolvedValueOnce({ ok: true, json: () => Promise.resolve({ data: {} }) });
    render(<OptimizationModeSelect current="smart" canManage />);
    fireEvent.click(screen.getByLabelText(/cheapest/i));
    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1));
    const [url, init] = fetchMock.mock.calls[0] as [string, { method: string; body: string }];
    expect(url).toBe('/api/org-settings');
    expect(init.method).toBe('POST');
    expect(JSON.parse(init.body)).toEqual({
      key: 'optimization.default_mode',
      value: 'cheapest',
    });
    await waitFor(() => expect(refreshMock).toHaveBeenCalled());
  });

  it('reverts and toasts on 403', async () => {
    fetchMock.mockResolvedValueOnce({
      ok: false,
      status: 403,
      json: () => Promise.resolve({ error: 'forbidden', code: 'capability' }),
    });
    render(<OptimizationModeSelect current="smart" canManage />);
    fireEvent.click(screen.getByLabelText(/cheapest/i));
    await waitFor(() => expect(screen.getByText(/can't change settings/i)).toBeTruthy());
    // Smart should be the currently checked radio after revert
    const smartInput = screen.getByLabelText(/smart/i);
    expect(smartInput).toHaveProperty('checked', true);
  });
});

// Staff lost settings.write in 20260728012910 and the RPC enforces it, so an
// ungated radio flips, fires, 403s and reverts. Both migrations are already in
// production, which is what makes this a live dead end rather than a hypothetical.
describe('<OptimizationModeSelect> for a user who cannot manage settings', () => {
  it('disables every mode radio', () => {
    render(<OptimizationModeSelect current="smart" canManage={false} />);
    for (const radio of screen.getAllByRole('radio')) expect(radio).toBeDisabled();
  });

  it('says who can change it instead of leaving a dead control', () => {
    render(<OptimizationModeSelect current="smart" canManage={false} />);
    expect(screen.getByText('An owner or manager changes this.')).toBeInTheDocument();
  });

  it('still shows the current mode — reading it is not an admin action', () => {
    render(<OptimizationModeSelect current="cheapest" canManage={false} />);
    expect(screen.getByRole('radio', { name: /cheapest/i })).toBeChecked();
  });
});
