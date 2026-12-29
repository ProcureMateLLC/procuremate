'use client';

import { useId, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useConfirm } from '@/components/ui/confirm-dialog';
import {
  AUTONOMOUS_MODE_EXPLANATION,
  AUTONOMOUS_MODE_STILL_ASKS,
  AUTONOMOUS_MODE_TITLE,
} from '@/lib/cameras/autonomous-mode';

const ROUTE = '/api/ui/cameras/autonomous-mode';
const CONNECTION_LOST = 'The connection was interrupted. Try again.';

/**
 * The one switch for autonomous mode (PM-497). Everyone sees whether it is on;
 * only owners and managers can change it, and turning it on asks first.
 * `enabled` is null when the page could not read the setting.
 */
export function AutonomousModeCard({
  enabled,
  canManage,
}: {
  enabled: boolean | null;
  canManage: boolean;
}) {
  const descriptionId = useId();
  const router = useRouter();
  const confirm = useConfirm();
  const [on, setOn] = useState(enabled);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function change(next: boolean) {
    if (saving || on === null || !canManage) return;
    setSaving(true);
    setError(null);
    try {
      if (next) {
        const accepted = await confirm({
          title: `${AUTONOMOUS_MODE_TITLE}?`,
          description: `${AUTONOMOUS_MODE_EXPLANATION} ${AUTONOMOUS_MODE_STILL_ASKS}`,
          confirmLabel: 'Turn on',
        });
        if (!accepted) return;
      }
      const response = await fetch(ROUTE, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled: next }),
        cache: 'no-store',
      });
      let result: { ok?: boolean; data?: { enabled?: unknown }; error?: { message?: string } } = {};
      try {
        result = (await response.json()) as typeof result;
      } catch {
        // An empty or broken body: the status below still decides.
      }
      if (!response.ok || !result.ok || typeof result.data?.enabled !== 'boolean') {
        setError(result.error?.message ?? CONNECTION_LOST);
        return;
      }
      setOn(result.data.enabled);
      router.refresh();
    } catch {
      setError(CONNECTION_LOST);
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="inv-auto-counts" aria-label={AUTONOMOUS_MODE_TITLE}>
      <div className="inv-auto-counts-copy">
        <strong>{AUTONOMOUS_MODE_TITLE}</strong>
        <p id={descriptionId}>
          {on === null
            ? 'Couldn’t load this setting. Refresh to try again.'
            : on
              ? 'All cameras: clear changes update counts. Others need review.'
              : 'All cameras: review changes before counts update.'}
        </p>
        <details className="inv-auto-counts-help">
          <summary>How it works</summary>
          <p>{AUTONOMOUS_MODE_EXPLANATION}</p>
          <p>{AUTONOMOUS_MODE_STILL_ASKS}</p>
        </details>
        {!canManage ? <p>Only an owner or manager can change this.</p> : null}
        {error ? <p role="alert">{error}</p> : null}
      </div>
      <div className="inv-auto-counts-control">
        <span>{saving ? 'Saving…' : on === null ? 'Unavailable' : on ? 'On' : 'Off'}</span>
        <button
          type="button"
          role="switch"
          aria-label={AUTONOMOUS_MODE_TITLE}
          aria-checked={on === true}
          aria-describedby={descriptionId}
          disabled={saving || on === null || !canManage}
          className="inv-auto-counts-switch"
          onClick={() => void change(!on)}
        >
          <span aria-hidden="true" />
        </button>
      </div>
    </section>
  );
}
