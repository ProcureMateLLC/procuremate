'use client';

import { Suspense, useCallback, useEffect, useState } from 'react';
import Link from 'next/link';
import { useRouter, useSearchParams } from 'next/navigation';
import { createClient } from '@/lib/supabase/client';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card';
import { readVerifiedUser } from '@/lib/auth/verified-user';
import {
  SESSION_UNAVAILABLE_MESSAGE,
  SessionUnavailableError,
} from '@/lib/auth/session-unavailable';

interface InviteInfo {
  found: boolean;
  email?: string;
  organizationName?: string;
  status?: 'pending' | 'accepted' | 'revoked' | 'expired';
  expired?: boolean;
}

function InviteAccept() {
  const router = useRouter();
  const params = useSearchParams();
  const token = params.get('token') ?? '';
  const [supabase] = useState(() => createClient());

  const [info, setInfo] = useState<InviteInfo | null>(null);
  const [signedIn, setSignedIn] = useState<boolean | null>(null);
  const [email, setEmail] = useState('');
  const [busy, setBusy] = useState(false);
  const [requestError, setError] = useState<string | null>(null);
  // A link with no token can never load — derived, not set from the load
  // effect (react-hooks/set-state-in-effect).
  const error = requestError ?? (token ? null : 'This invitation link is missing its token.');
  const [magicSent, setMagicSent] = useState(false);

  const load = useCallback(async () => {
    if (!token) return; // the missing-token error is derived at render below
    setError(null);
    setSignedIn(null);
    try {
      const res = await fetch(`/api/invite/info?token=${encodeURIComponent(token)}`);
      const body = (await res.json()) as { data?: InviteInfo } | null;
      if (!res.ok || !body?.data) throw new Error('Invitation lookup unavailable');
      const data = body.data;
      setInfo(data);
      if (data.email) setEmail(data.email);
      const user = await readVerifiedUser(supabase);
      setSignedIn(Boolean(user));
    } catch (error) {
      setError(
        error instanceof SessionUnavailableError
          ? SESSION_UNAVAILABLE_MESSAGE
          : 'Could not load your invitation. Please try again.',
      );
    }
  }, [token, supabase]);

  useEffect(() => {
    // Deferred one microtask: the effect body itself must not schedule state
    // updates synchronously (react-hooks/set-state-in-effect), and the loader
    // sets loading/error state on its own schedule once it runs.
    queueMicrotask(() => void load());
  }, [load]);

  async function accept() {
    setBusy(true);
    setError(null);
    const res = await fetch('/api/invite/accept', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
    });
    setBusy(false);
    if (!res.ok) {
      const b = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
      setError(b?.error?.message ?? 'Could not accept the invitation.');
      return;
    }
    router.push('/dashboard');
  }

  async function sendMagicLink() {
    if (!email.trim()) return;
    setBusy(true);
    setError(null);
    const { error: otpErr } = await supabase.auth.signInWithOtp({
      email: email.trim(),
      options: {
        emailRedirectTo: `${location.origin}/invite/accept?token=${encodeURIComponent(token)}`,
      },
    });
    setBusy(false);
    if (otpErr) {
      setError(otpErr.message);
      return;
    }
    setMagicSent(true);
  }

  const notUsable =
    info?.found === false || info?.expired === true || (info?.status && info.status !== 'pending');

  return (
    <div className="mx-auto flex min-h-screen max-w-md items-center px-4">
      <Card className="w-full">
        <CardHeader>
          <CardTitle>
            {info?.organizationName ? `Join ${info.organizationName}` : 'Accept your invitation'}
          </CardTitle>
          <CardDescription>
            {notUsable
              ? 'This invitation can no longer be used.'
              : 'You have been invited to a ProcureMate workspace.'}
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-4">
          {!notUsable && signedIn === null && !error && (
            <p className="text-body-sm text-navy-50">Loading…</p>
          )}

          {notUsable && (
            <>
              <p className="text-body-sm text-navy-50">
                {info?.status === 'accepted'
                  ? 'This invitation has already been accepted — sign in to your workspace.'
                  : info?.expired
                    ? 'This invitation has expired. Ask an owner or manager to send a new one.'
                    : 'This invitation is no longer valid. Ask an owner or manager to send a new one.'}
              </p>
              {info?.status === 'accepted' && (
                <Button asChild className="w-full">
                  <Link href="/login">Go to sign in</Link>
                </Button>
              )}
            </>
          )}

          {!notUsable && info?.found && signedIn === true && (
            <Button onClick={() => void accept()} disabled={busy} className="w-full">
              {busy ? 'Joining…' : `Accept & join ${info.organizationName ?? 'workspace'}`}
            </Button>
          )}

          {!notUsable && info?.found && signedIn === false && (
            <>
              {magicSent ? (
                <p className="text-body-sm text-green">
                  Check {email} for a sign-in link, then return here to finish joining.
                </p>
              ) : (
                <div className="space-y-2">
                  <Label>Sign in to accept</Label>
                  <Input
                    type="email"
                    value={email}
                    onChange={(e) => setEmail(e.target.value)}
                    placeholder="you@example.com"
                  />
                  <Button
                    onClick={() => void sendMagicLink()}
                    disabled={busy || !email.trim()}
                    className="w-full"
                  >
                    {busy ? 'Sending…' : 'Email me a sign-in link'}
                  </Button>
                  <p className="text-tiny text-navy-50">
                    Use the email this invitation was sent to.
                  </p>
                </div>
              )}
            </>
          )}

          {error && (
            <p className="text-body-sm text-destructive" role="alert">
              {error}
            </p>
          )}
          {requestError && signedIn === null && (
            <Button onClick={() => void load()} className="w-full">
              Try again
            </Button>
          )}
        </CardContent>
      </Card>
    </div>
  );
}

export default function InviteAcceptPage() {
  return (
    <Suspense fallback={null}>
      <InviteAccept />
    </Suspense>
  );
}
