'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useSearchParams } from 'next/navigation';
import { Lock, Mail } from 'lucide-react';
import { createClient } from '@/lib/supabase/client';
import { Button } from '@/components/ui/button';
import { AuthField } from '@/components/auth/auth-field';
import { AuthMessage } from '@/components/auth/auth-message';
import { GoogleButton } from '@/components/auth/google-button';
import { AppleButton } from '@/components/auth/apple-button';
import { safeRedirectPath } from '@/lib/url/safe-redirect';
import { isBillingPlan } from '@/lib/billing/pricing';

export function LoginForm() {
  const search = useSearchParams();
  const initialError = search.get('error');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [error, setError] = useState<string | null>(initialError);
  const [loading, setLoading] = useState(false);
  const [oauthPending, setOauthPending] = useState(false);

  const plan = search.get('plan');
  const next = safeRedirectPath(
    search.get('redirect') ?? (isBillingPlan(plan) ? `/onboarding?plan=${plan}` : undefined),
  );

  async function onSubmit(e: React.FormEvent) {
    e.preventDefault();
    if (loading || oauthPending) return;
    setError(null);
    setLoading(true);
    // Sign in through our server route so the attempt is rate-limited (5 / 15 min
    // / IP) — calling supabase.auth.signInWithPassword from the browser can't be
    // throttled at our layer. The route sets the session cookies on its response.
    let res: Response;
    try {
      res = await fetch('/api/auth/login', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ email, password }),
      });
    } catch {
      setLoading(false);
      setError('Could not reach the server. Check your connection and try again.');
      return;
    }
    if (!res.ok) {
      setLoading(false);
      const body = (await res.json().catch(() => null)) as {
        error?: { message?: string };
      } | null;
      setError(body?.error?.message ?? 'Could not sign in. Please try again.');
      return;
    }
    // Full-page navigation forces the browser to apply the freshly-set auth
    // cookies before the server-side render of `next` runs. Using
    // router.push + router.refresh raced cookie settlement on Vercel prod —
    // the dashboard SSR sometimes saw stale auth and bounced through /login
    // back to the marketing root.
    window.location.href = next;
  }

  async function onOAuth(provider: 'google' | 'apple') {
    if (loading || oauthPending) return;
    setError(null);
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

  return (
    // Uneven on purpose: the two credential fields sit tighter to each other
    // than to anything else, so they read as one block, and the commitment
    // (Sign in) gets its own air.
    <form onSubmit={(e) => void onSubmit(e)} className="space-y-5">
      <div className="space-y-4">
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
          labelAccessory={
            <Link
              href="/forgot-password"
              className="rounded-sm text-body-sm font-medium text-navy-60 underline-offset-4 transition-colors hover:text-navy hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-aqua/50"
            >
              Forgot password?
            </Link>
          }
          icon={Lock}
          type="password"
          autoComplete="current-password"
          required
          placeholder="••••••••"
          value={password}
          onChange={setPassword}
        />
      </div>

      <AuthMessage error={error} />

      <Button
        type="submit"
        size="lg"
        loading={loading}
        disabled={oauthPending}
        loadingLabel="Signing in"
        className="w-full"
      >
        {loading ? 'Signing in…' : 'Sign in'}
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
