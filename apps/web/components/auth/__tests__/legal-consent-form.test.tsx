import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { LegalConsentForm } from '../legal-consent-form';
import { signOutCurrentDevice } from '../sign-out-button';

vi.mock('../sign-out-button', () => ({ signOutCurrentDevice: vi.fn(() => Promise.resolve()) }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

it('requires a checked acceptance, saves the displayed version and resumes the destination', async () => {
  const fetchMock = vi.fn().mockResolvedValue(new Response(null, { status: 200 }));
  vi.stubGlobal('fetch', fetchMock);
  render(<LegalConsentForm version="current-policy" next="#accepted" />);
  const continueButton = screen.getByRole('button', { name: 'Agree and continue' });
  expect(continueButton).toBeDisabled();
  expect(screen.getByRole('link', { name: 'Terms of Service' })).toHaveAttribute('href', '/terms');
  expect(screen.getByRole('link', { name: 'Privacy Policy' })).toHaveAttribute('href', '/privacy');
  fireEvent.click(screen.getByRole('checkbox'));
  fireEvent.click(continueButton);
  await waitFor(() => expect(window.location.hash).toBe('#accepted'));
  expect(fetchMock).toHaveBeenCalledWith(
    '/api/auth/consent',
    expect.objectContaining({
      body: JSON.stringify({ accepted: true, version: 'current-policy' }),
    }),
  );
});

it.each([503, 409])(
  'keeps failed consent visible with a next action for HTTP %s',
  async (status) => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(null, { status })));
    render(<LegalConsentForm version="current-policy" next="#success" />);
    fireEvent.click(screen.getByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'Agree and continue' }));
    expect(await screen.findByRole('alert')).toBeVisible();
    expect(window.location.hash).not.toBe('#success');
    expect(
      screen.getByRole('button', { name: status === 409 ? 'Refresh terms' : 'Agree and continue' }),
    ).toBeEnabled();
  },
);

it('offers sign out without accepting', async () => {
  render(<LegalConsentForm version="current-policy" next="/dashboard" />);
  fireEvent.click(screen.getByRole('button', { name: 'Sign out' }));
  await waitFor(() => expect(signOutCurrentDevice).toHaveBeenCalledTimes(1));
});
