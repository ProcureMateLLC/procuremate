'use client';

import { useState } from 'react';
import { createClient } from '@/lib/supabase/client';

export function MobileWorkspaceMismatch({
  currentWorkspace,
  returnPath,
}: {
  currentWorkspace: string;
  returnPath: string;
}) {
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  async function changeAccount(): Promise<void> {
    setPending(true);
    setFailed(false);
    try {
      const supabase = createClient();
      const { error } = await supabase.auth.signOut({ scope: 'local' });
      if (error) throw error;
      window.location.href = `/login?redirect=${encodeURIComponent(returnPath)}`;
    } catch {
      setPending(false);
      setFailed(true);
    }
  }

  return (
    <main className="grid min-h-dvh place-items-center bg-white px-6 py-12">
      <section
        className="w-full max-w-md rounded-xl border border-border bg-card p-6 shadow-sm"
        aria-labelledby="workspace-mismatch-title"
      >
        <p className="text-aqua-deep text-body-sm font-bold uppercase tracking-wide">
          Workspace check
        </p>
        <h1 id="workspace-mismatch-title" className="mt-2 text-h2 font-bold text-navy">
          Sign in with the mobile workspace
        </h1>
        <p className="mt-3 text-body text-navy-70">
          This browser is signed into <strong>{currentWorkspace}</strong>, which is different from
          the workspace open in the ProcureMate app. Nothing was opened or changed.
        </p>
        {failed ? (
          <p className="mt-4 text-body-sm text-destructive" role="alert">
            The browser session could not be cleared. Close this window and sign out on the web.
          </p>
        ) : null}
        <button
          type="button"
          className="mt-6 min-h-11 w-full rounded-md bg-navy px-4 py-3 font-semibold text-white disabled:opacity-60"
          disabled={pending}
          onClick={() => void changeAccount()}
        >
          {pending ? 'Signing out…' : 'Use another account'}
        </button>
      </section>
    </main>
  );
}
