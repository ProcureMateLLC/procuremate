'use client';

import { useState } from 'react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Label } from '@/components/ui/label';
import { resolveDesktopEmailLink } from '@/lib/auth/desktop-email-link';

export function DesktopEmailLinkForm({ purpose }: { purpose: 'recovery' | 'signup' }) {
  const [link, setLink] = useState('');
  const [error, setError] = useState<string | null>(null);
  const label = purpose === 'recovery' ? 'Reset link' : 'Confirmation link';
  return (
    <form
      className="space-y-4"
      onSubmit={(event) => {
        event.preventDefault();
        const destination = resolveDesktopEmailLink(link, window.location.origin, purpose);
        if (!destination) {
          setError(
            `Copy the ${label.toLowerCase()} from your ProcureMate email and paste it here.`,
          );
          return;
        }
        window.location.assign(destination);
      }}
    >
      <p className="text-body-sm text-navy-60">
        In your email, right-click the {purpose === 'recovery' ? 'reset' : 'confirmation'} button
        and copy its link. Paste it here to continue inside the app.
      </p>
      <div className="space-y-2">
        <Label htmlFor="email-link">{label}</Label>
        <Input
          id="email-link"
          type="password"
          autoComplete="off"
          required
          value={link}
          onChange={(event) => {
            setLink(event.target.value);
            setError(null);
          }}
        />
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <Button type="submit" className="w-full">
        {purpose === 'recovery' ? 'Continue to new password' : 'Confirm email'}
      </Button>
    </form>
  );
}
