import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import SignupPage from '@/app/signup/page';
import LoginPage from '@/app/login/page';
import { SignupForm } from '../signup-form';
import { LoginForm } from '../login-form';

const { oauth, fetchMock, query } = vi.hoisted(() => ({
  oauth: vi.fn(),
  fetchMock: vi.fn(),
  query: { value: '' },
}));
vi.mock('@/lib/supabase/client', () => ({
  createClient: () => ({ auth: { signInWithOAuth: oauth } }),
}));
vi.mock('@/lib/analytics/track', () => ({ identify: vi.fn(), track: vi.fn() }));
vi.mock('next/navigation', () => ({ useSearchParams: () => new URLSearchParams(query.value) }));

beforeEach(() => {
  query.value = '';
  oauth.mockResolvedValue({ error: null });
  fetchMock.mockResolvedValue(
    new Response(JSON.stringify({ ok: true, data: { status: 'confirm_email' } }), { status: 200 }),
  );
  vi.stubGlobal('fetch', fetchMock);
});
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

describe('pricing selection through account creation', () => {
  describe.each(['login', 'signup'] as const)('%s Google sign-in recovery', (surface) => {
    function renderForm() {
      render(surface === 'login' ? <LoginForm /> : <SignupForm />);
    }

    it.each(['returned', 'thrown'] as const)(
      'shows a useful error for a %s failure and permits retry',
      async (failure) => {
        if (failure === 'thrown') oauth.mockRejectedValueOnce(new Error('Network unavailable'));
        else oauth.mockResolvedValueOnce({ error: { message: 'Provider unavailable' } });
        renderForm();
        fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
        expect(
          await screen.findByText(
            'Google sign-in is unavailable. Please use another sign-in option.',
          ),
        ).toBeVisible();
        expect(screen.getByRole('button', { name: 'Continue with Google' })).toBeEnabled();
        fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
        await waitFor(() => expect(oauth).toHaveBeenCalledTimes(2));
        expect(screen.queryByText(/Google sign-in is unavailable/)).not.toBeInTheDocument();
      },
    );

    it('prevents overlapping Google and password submissions while opening the provider', async () => {
      let complete: ((value: { error: null }) => void) | undefined;
      const pending = new Promise<{ error: null }>((resolve) => {
        complete = resolve;
      });
      oauth.mockReturnValueOnce(pending);
      renderForm();
      const google = screen.getByRole('button', { name: 'Continue with Google' });
      fireEvent.click(google);
      expect(google).toBeDisabled();
      expect(
        screen.getByRole('button', { name: surface === 'login' ? 'Sign in' : 'Create account' }),
      ).toBeDisabled();
      fireEvent.click(google);
      fireEvent.submit(screen.getByLabelText('Email').closest('form')!);
      expect(oauth).toHaveBeenCalledTimes(1);
      expect(fetchMock).not.toHaveBeenCalled();
      await act(async () => {
        complete?.({ error: null });
        await pending;
      });
      expect(google).toBeEnabled();
    });
  });

  it('opens the selected onboarding plan when signup immediately establishes a session', async () => {
    fetchMock.mockResolvedValue(
      new Response(JSON.stringify({ ok: true, data: { status: 'signed_in', userId: 'u1' } }), {
        status: 200,
      }),
    );
    render(<SignupForm plan="pro" />);
    const location = { origin: window.location.origin, href: '' };
    vi.stubGlobal(
      'window',
      new Proxy(window, {
        get(target, key, receiver) {
          return key === 'location' ? location : (Reflect.get(target, key, receiver) as unknown);
        },
      }),
    );
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'owner@example.test' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'password123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    await waitFor(() => expect(location.href).toBe('/onboarding?plan=pro'));
  });

  it.each(['starter', 'pro'] as const)('sends %s interest with email signup', async (plan) => {
    render(<SignupForm plan={plan} />);
    fireEvent.change(screen.getByLabelText('Email'), { target: { value: 'owner@example.test' } });
    fireEvent.change(screen.getByLabelText('Password'), { target: { value: 'password123' } });
    fireEvent.click(screen.getByRole('button', { name: 'Create account' }));
    await screen.findByText('Check your email to confirm your account, then sign in.');
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/auth/signup',
      expect.objectContaining({
        body: JSON.stringify({ email: 'owner@example.test', password: 'password123', plan }),
      }),
    );
  });

  it('preserves Pro through both signup and login OAuth', async () => {
    const signup = render(<SignupForm plan="pro" />);
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
    await waitFor(() =>
      expect(oauth).toHaveBeenCalledWith({
        provider: 'google',
        options: {
          redirectTo: `${window.location.origin}/auth/callback?next=%2Fonboarding%3Fplan%3Dpro`,
        },
      }),
    );
    signup.unmount();
    query.value = 'plan=pro';
    render(<LoginForm />);
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
    expect(oauth).toHaveBeenLastCalledWith({
      provider: 'google',
      options: {
        redirectTo: `${window.location.origin}/auth/callback?next=%2Fonboarding%3Fplan%3Dpro`,
      },
    });
  });

  it('keeps an explicit login destination ahead of plan interest', () => {
    query.value = 'plan=pro&redirect=%2Finvite%2Faccept%3Ftoken%3Dabc';
    render(<LoginForm />);
    fireEvent.click(screen.getByRole('button', { name: 'Continue with Google' }));
    expect(oauth).toHaveBeenCalledWith({
      provider: 'google',
      options: {
        redirectTo: `${window.location.origin}/auth/callback?next=%2Finvite%2Faccept%3Ftoken%3Dabc`,
      },
    });
  });

  it('explains the cardless inventory trial and preserves Starter in the sign-in link', async () => {
    render(await SignupPage({ searchParams: Promise.resolve({ plan: 'starter' }) }));
    expect(screen.getByText(/Start with a 30-day trial, including one camera/)).toBeVisible();
    expect(screen.getByText(/You selected Starter/)).toBeVisible();
    expect(screen.queryByText(/connect a camera/i)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute(
      'href',
      '/login?plan=starter',
    );
  });

  it('keeps Pro on the create-account link and ignores invalid signup plans', async () => {
    const login = render(await LoginPage({ searchParams: Promise.resolve({ plan: 'pro' }) }));
    expect(screen.getByRole('link', { name: 'Create an account' })).toHaveAttribute(
      'href',
      '/signup?plan=pro',
    );
    login.unmount();
    render(await SignupPage({ searchParams: Promise.resolve({ plan: ['pro', 'starter'] }) }));
    expect(screen.queryByText(/You selected/)).not.toBeInTheDocument();
    expect(screen.getByRole('link', { name: 'Sign in' })).toHaveAttribute('href', '/login');
  });

  it.each([
    { redirect: '/onboarding?plan=pro', expected: '/signup?plan=pro' },
    { redirect: '/onboarding?plan=enterprise', expected: '/signup' },
    { redirect: '//evil.example/onboarding?plan=pro', expected: '/signup' },
  ])(
    'derives account-creation interest only from a safe onboarding redirect: $redirect',
    async ({ redirect, expected }) => {
      render(await LoginPage({ searchParams: Promise.resolve({ redirect }) }));
      expect(screen.getByRole('link', { name: 'Create an account' })).toHaveAttribute(
        'href',
        expected,
      );
    },
  );
});
