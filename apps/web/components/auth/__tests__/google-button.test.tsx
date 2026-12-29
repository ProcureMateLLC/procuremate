import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GoogleButton } from '../google-button';
import { AppleButton } from '../apple-button';
import { LoginForm } from '../login-form';

const auth = vi.hoisted(() => ({ signInWithOAuth: vi.fn(() => Promise.resolve({ error: null })) }));
vi.mock('@/lib/supabase/client', () => ({ createClient: () => ({ auth }) }));
vi.mock('next/navigation', () => ({
  useSearchParams: () => new URLSearchParams('redirect=/camera/connect'),
}));

const originalUA = navigator.userAgent;
afterEach(() => {
  cleanup();
  delete window.procuremateDesktopGoogleSignIn;
  delete window.procuremateDesktopAppleSignIn;
  auth.signInWithOAuth.mockClear();
  Object.defineProperty(navigator, 'userAgent', { value: originalUA, configurable: true });
});
describe('sign-in choices', () => {
  it.each(['Google', 'Apple'])('shows and starts %s from the desktop login form', (provider) => {
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 Electron/43.0.0',
      configurable: true,
    });
    window.procuremateDesktopGoogleSignIn = true;
    window.procuremateDesktopAppleSignIn = true;
    render(<LoginForm />);
    expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'Continue with Apple' })).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: `Continue with ${provider}` }));
    expect(auth.signInWithOAuth).toHaveBeenCalledWith({
      provider: provider.toLowerCase(),
      options: { redirectTo: `${window.location.origin}/auth/callback?next=%2Fcamera%2Fconnect` },
    });
  });
  it('does not offer unsupported Apple sign-in to an older desktop', () => {
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 Electron/43.0.0',
      configurable: true,
    });
    render(<AppleButton onClick={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'Continue with Apple' })).not.toBeInTheDocument();
  });
  it('restores Google for the desktop release with browser return support', () => {
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 Electron/43.0.0',
      configurable: true,
    });
    window.procuremateDesktopGoogleSignIn = true;
    render(<GoogleButton onClick={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeInTheDocument();
    expect(
      screen.queryByRole('link', { name: 'Set or reset your password' }),
    ).not.toBeInTheDocument();
  });
  it('keeps Google available in a regular browser', () => {
    render(<GoogleButton onClick={vi.fn()} />);
    expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeInTheDocument();
  });
  it('offers password recovery instead of Google in an unprivileged Electron window', () => {
    Object.defineProperty(navigator, 'userAgent', {
      value: 'Mozilla/5.0 Electron/43.0.0',
      configurable: true,
    });
    render(<GoogleButton onClick={vi.fn()} />);
    expect(screen.queryByRole('button', { name: 'Continue with Google' })).not.toBeInTheDocument();
    expect(screen.queryByRole('separator')).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Set or reset your password' })).toHaveAttribute(
      'href',
      '/forgot-password',
    );
  });
});
