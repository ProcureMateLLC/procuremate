'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Lock, Mail } from 'lucide-react';
import { createClient } from '@/lib/supabase/client';
import { Button } from '@/components/ui/button';
import { AuthField } from '@/components/auth/auth-field';
import { AuthMessage } from '@/components/auth/auth-message';
import { GoogleButton } from '@/components/auth/google-button';
import { AppleButton } from '@/components/auth/apple-button';
import { identify, track } from '@/lib/analytics/track';
import { friendlyAuthError } from '@/lib/auth/error-messages';
import { useDesktopAuth } from './use-desktop-auth';
import { DesktopEmailLinkForm } from './desktop-email-link-form';
import type { BillingPlanId } from '@/lib/billing/pricing';

/**
 * Account creation only. Guided onboarding creates the organization; the
 * selected plan is purchase interest, never a grant of paid access.
 */
export function SignupForm({ plan }: { plan?: BillingPlanId }) {
  const [email, setEmail] = useState('');
  const desktop = useDesktopAuth();
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [oauthPending, setOauthPending] = useState(false);
  const next = plan ? `/onboarding?plan=${plan}` : '/onboarding';

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (loading || oauthPending) return;
    setError(null);
    setInfo(null);
    setLoading(true);

    // Create the account through our server route so the attempt is rate-limited
    // (5 / 15 min / IP). The route neutralizes email enumeration server-side and
    // sets session cookies on its response when confirmation isn't required.
    let res: Response;
    try {
      res = await fetch('/api/auth/signup', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password, ...(plan ? { plan } : {}) }),
      });
    } catch {
      setLoading(false);
      setError('Could not reach the server. Check your connection and try again.');
      return;
    }
    const body = (await res.json().catch(() => null)) as {
      data?: { status?: string; userId?: string };
      error?: { message?: string };
    } | null;

    if (!res.ok) {
      setLoading(false);
      setError(friendlyAuthError(body?.error?.message, 'Signup failed'));
      return;
    }

    if (body?.data?.status === 'signed_in' && body.data.userId) {
      identify(body.data.userId, { email });
      track('signup_completed', {});
      window.location.href = next;
      return;
    }

    // Email confirmation required (or a neutralized duplicate signup).
    setLoading(false);
    setInfo('Check your email to confirm your account, then sign in.');
  }

  async function onOAuth(provider: 'google' | 'apple') {
    if (loading || oauthPending) return;
    setError(null);
    setInfo(null);
    setOauthPending(true);
    try {
      const supabase = createClient();
      const callback = new URL(`${window.location.origin}/auth/callback`);
      callback.searchParams.set('next', next);
      const { error: oauthError } = await supabase.auth.signInWithOAuth({
        provider,
        options: { redirectTo: callback.toString() },
      });
      if (oauthError) throw oauthError;
    } catch {
      setError(
        `${provider === 'apple' ? 'Apple' : 'Google'} sign-in is unavailable. Please use another sign-in option.`,
      );
    } finally {
      setOauthPending(false);
    }
  }

  if (desktop && info) {
    return (
      <div className="space-y-4">
        <AuthMessage info={info} />
        <DesktopEmailLinkForm purpose="signup" />
      </div>
    );
  }

  return (
    <form onSubmit={(e) => void onSubmit(e)} className="space-y-5">
      <AuthField
        label="Email"
        icon={Mail}
        type="email"
        autoComplete="email"
        required
        placeholder="you@company.com"
        value={email}
        onChange={setEmail}
      />
      <AuthField
        label="Password"
        icon={Lock}
        type="password"
        autoComplete="new-password"
        required
        minLength={8}
        placeholder="At least 8 characters"
        value={password}
        onChange={setPassword}
      />

      <AuthMessage error={error} info={info} />

      <Button
        type="submit"
        size="lg"
        loading={loading}
        disabled={oauthPending}
        loadingLabel="Creating account"
        className="w-full"
      >
        {loading ? 'Creating…' : 'Create account'}
      </Button>

      <GoogleButton onClick={() => void onOAuth('google')} disabled={loading || oauthPending} />
      <AppleButton onClick={() => void onOAuth('apple')} disabled={loading || oauthPending} />

      <p className="text-center text-body-sm text-navy-50">
        <Link
          href="/terms"
          className="font-medium text-navy-60 underline-offset-4 hover:text-navy hover:underline"
        >
          Terms
        </Link>{' '}
        &amp;{' '}
        <Link
          href="/privacy"
          className="font-medium text-navy-60 underline-offset-4 hover:text-navy hover:underline"
        >
          Privacy Policy
        </Link>
        .
      </p>
    </form>
  );
}
