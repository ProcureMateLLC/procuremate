import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DesktopEmailLinkForm } from '../desktop-email-link-form';
import { ForgotPasswordForm } from '../forgot-password-form';

const originalUA = navigator.userAgent;
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Object.defineProperty(navigator, 'userAgent', { value: originalUA, configurable: true });
});
describe('desktop email confirmation', () => {
  it('rejects an unrelated reset link without navigating away and allows correction', () => {
    render(<DesktopEmailLinkForm purpose="recovery" />);
    fireEvent.change(screen.getByLabelText('Reset link'), {
      target: { value: 'https://evil.test' },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Continue to new password' }));
    expect(screen.getByRole('alert')).toHaveTextContent('Copy the reset link');
    fireEvent.change(screen.getByLabelText('Reset link'), {
      target: { value: 'https://www.procuremateai.com/auth/confirm' },
    });
    expect(screen.queryByRole('alert')).not.toBeInTheDocument();
  });
  it('provides an in-app next step after requesting password recovery on desktop', async () => {
    Object.defineProperty(navigator, 'userAgent', { value: 'Electron/43.0.0', configurable: true });
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
    render(<ForgotPasswordForm />);
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'qa@example.test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send reset link' }));
    expect(await screen.findByLabelText('Reset link')).toBeInTheDocument();
    expect(screen.getByText(/If an account exists/)).toBeInTheDocument();
  });
  it('keeps the regular browser recovery flow unchanged', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue({ ok: true }));
    render(<ForgotPasswordForm />);
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'qa@example.test' } });
    fireEvent.click(screen.getByRole('button', { name: 'Send reset link' }));
    await screen.findByText(/If an account exists/);
    expect(screen.queryByLabelText('Reset link')).not.toBeInTheDocument();
  });
});
