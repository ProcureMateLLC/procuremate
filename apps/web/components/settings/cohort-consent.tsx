'use client';
import { useState } from 'react';
import { useMounted } from '@/components/shared/use-mounted';
import { Button } from '@/components/ui/button';
import {
  COHORT_POLICY,
  cohortConsentSchema,
  type CohortConsent as Consent,
} from '@/lib/buy/cohort';

export function CohortConsent({ initial }: { initial: Consent | null }) {
  const mounted = useMounted();
  const [consent, setConsent] = useState(initial),
    [checked, setChecked] = useState(false);
  const [busy, setBusy] = useState(false),
    [message, setMessage] = useState('');
  async function change(withdraw: boolean) {
    if (busy || (!withdraw && (!checked || !consent))) return;
    setBusy(true);
    setMessage('');
    try {
      const response = await fetch('/api/buy/cohort-consent', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(
          withdraw
            ? { action: 'withdraw' }
            : {
                action: 'opt_in',
                expectedRevision: consent!.revision,
                policyVersion: COHORT_POLICY,
                consent: true,
              },
        ),
      });
      if (!response.ok) {
        setMessage(
          response.status === 409
            ? 'Consent changed. Reload settings to review the current choice.'
            : 'Could not save your choice. Try again.',
        );
        return;
      }
      const body: unknown = await response.json();
      const parsed = cohortConsentSchema.parse(
        (body as { data?: { consent?: unknown } }).data?.consent,
      );
      if (consent && parsed.organizationId !== consent.organizationId)
        throw Error('Consent scope changed');
      setConsent(parsed);
      setChecked(false);
      setMessage(
        parsed.optedIn
          ? 'Permission saved. Industry suggestions remain off until privacy and eligible-data reviews pass.'
          : 'Permission withdrawn. Your contributions are excluded from new aggregates and existing releases are invalidated.',
      );
    } catch {
      setMessage('Could not save your choice. Try again.');
    } finally {
      setBusy(false);
    }
  }
  return (
    <section className="pm-home-card space-y-3" aria-labelledby="cohort-consent-title">
      <h3 id="cohort-consent-title" className="text-h3">
        Industry suggestions
      </h3>
      <p className="text-body-sm">
        Optional permission to include eligible procurement purchases in grouped industry
        suggestions. No raw invoices, buyer names or negotiated prices are shared. This is separate
        from your team’s own purchase history.
      </p>
      <p className="text-body-sm">
        Suggestions are not active. Source-use rights, privacy review and sufficient eligible
        businesses are required first.
      </p>
      {!consent ? (
        <p role="status">
          Your current choice is unavailable. Reload settings to view it. You can still withdraw
          permission below.
        </p>
      ) : (
        <p>
          Permission: <strong>{consent.optedIn ? 'On' : 'Off'}</strong>
        </p>
      )}
      {consent && !consent.optedIn && (
        <label className="flex items-start gap-2 text-body-sm">
          <input
            type="checkbox"
            checked={checked}
            disabled={busy || !mounted}
            onChange={(e) => setChecked(e.target.checked)}
          />
          <span>
            I authorize eligible purchases from this organization to contribute to cross-business
            procurement suggestions. I can withdraw this permission at any time.
          </span>
        </label>
      )}
      {consent && !consent.optedIn && (
        <Button disabled={busy || !mounted || !checked} onClick={() => void change(false)}>
          {busy ? 'Saving…' : 'Save permission'}
        </Button>
      )}
      {(!consent || consent.optedIn) && (
        <Button disabled={busy || !mounted} onClick={() => void change(true)}>
          {busy ? 'Withdrawing…' : 'Withdraw permission'}
        </Button>
      )}
      {message && <p role="status">{message}</p>}
    </section>
  );
}
