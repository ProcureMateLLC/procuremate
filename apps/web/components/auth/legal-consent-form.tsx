'use client';

import { useState } from 'react';
import Link from 'next/link';
import { Button } from '@/components/ui/button';
import { AuthMessage } from './auth-message';
import { signOutCurrentDevice } from './sign-out-button';

export function LegalConsentForm({ version, next }: { version: string; next: string }) {
  const [accepted, setAccepted] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [outdated, setOutdated] = useState(false);
  async function signOut() {
    if (busy) return;
    setBusy(true);
    setError(null);
    try {
      await signOutCurrentDevice();
    } catch {
      setError('Could not sign out. Please try again.');
    } finally {
      setBusy(false);
    }
  }
  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (!accepted || busy) return;
    setBusy(true);
    setError(null);
    try {
      const response = await fetch('/api/auth/consent', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ accepted: true, version }),
      });
      if (!response.ok) {
        setOutdated(response.status === 409);
        setError(
          response.status === 409
            ? 'The terms have changed. Refresh this page to review them.'
            : 'We could not save your acceptance. Please try again.',
        );
        return;
      }
      window.location.href = next;
    } catch {
      setError('Could not reach the server. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <form className="space-y-5" onSubmit={(event) => void submit(event)}>
      <label className="flex items-start gap-3 text-body text-navy">
        <input
          type="checkbox"
          required
          checked={accepted}
          disabled={busy}
          onChange={(event) => setAccepted(event.target.checked)}
          className="mt-1 h-5 w-5"
        />
        <span>
          I agree to the{' '}
          <Link href="/terms" target="_blank" className="underline">
            Terms of Service
          </Link>{' '}
          and{' '}
          <Link href="/privacy" target="_blank" className="underline">
            Privacy Policy
          </Link>
          .
        </span>
      </label>
      {error ? (
        <div role="alert">
          <AuthMessage error={error} />
        </div>
      ) : null}
      {outdated ? (
        <Button type="button" className="w-full" onClick={() => window.location.reload()}>
          Refresh terms
        </Button>
      ) : (
        <Button type="submit" disabled={!accepted || busy} loading={busy} className="w-full">
          Agree and continue
        </Button>
      )}
      <Button type="button" variant="ghost" disabled={busy} onClick={() => void signOut()}>
        Sign out
      </Button>
    </form>
  );
}
