'use client';

import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { Spinner } from '@/components/ui/spinner';
import { useConfirm } from '@/components/ui/confirm-dialog';

/**
 * Cut off a paired camera runtime's credentials.
 *
 * The action people reach for when a facility PC is replaced, repurposed, or
 * goes missing — until now there was no way to do it at all, and the token in
 * that machine's keychain stayed valid indefinitely.
 *
 * Confirmed rather than immediate, because it stops monitoring at the site. It
 * is reversible (pairing again restores it, and nothing queued on the helper is
 * lost), so the prompt says so instead of using scare language.
 */
export function RevokeHelperButton({ agentId }: { agentId: string }) {
  const router = useRouter();
  const confirm = useConfirm();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function revoke() {
    // A plain <button> keeps firing while `pending` is only advisory (aria-busy), so
    // the double-submit guard the Button primitive used to provide lives here now.
    if (pending) return;
    const confirmed = await confirm({
      title: 'Disconnect this camera runtime?',
      description:
        'Its cameras stop reporting to this workspace until the runtime is reconnected. Nothing already recorded is lost, and anything not sent yet stays safe on the facility computer.',
      confirmLabel: 'Disconnect runtime',
      destructive: true,
    });
    if (!confirmed) return;

    setPending(true);
    setError(null);
    try {
      const response = await fetch(`/api/agent/${agentId}/revoke`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        cache: 'no-store',
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => null)) as {
          error?: { message?: string };
        } | null;
        setError(body?.error?.message ?? 'Could not disconnect the camera runtime.');
        return;
      }
      router.refresh();
    } catch {
      setError('Could not reach the server — check your connection and try again.');
    } finally {
      setPending(false);
    }
  }

  return (
    // `.pm-btn is-danger` rather than <Button variant="destructive">: it renders in
    // the Helper card's `.cam-helper-actions` row beside other `.pm-btn` controls,
    // and the two button systems disagree on height, radius and weight — sibling
    // buttons doing the same kind of job looked like unrelated controls.
    <div className="flex flex-col items-start gap-1">
      <button
        type="button"
        className="pm-btn is-danger"
        aria-busy={pending}
        onClick={() => void revoke()}
      >
        {pending ? <Spinner size="sm" label="Disconnecting" /> : null}
        Disconnect runtime
      </button>
      {error ? (
        <span role="alert" className="text-xs text-[var(--pm-err)]">
          {error}
        </span>
      ) : null}
    </div>
  );
}
