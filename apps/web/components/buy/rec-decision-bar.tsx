'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import type { RecDecisionModel } from '@/lib/buy/rec-decision';

/**
 * The Approve / Not now decision on an Argus savings recommendation.
 *
 * A rec is born `active` and only `accept_recommendation` moves it to
 * `accepted` — the state that unlocks Mark purchased, the Orders tab, Receiving
 * and realized savings. Nothing in the UI ever called it, so recs sat at
 * `active` forever and everything downstream was unreachable.
 *
 * Mirrors MarkPurchasedButton's shape (the sibling lifecycle action): optimistic
 * disable, a calm note on 403, refresh on success so the card re-renders from
 * the new status.
 */
export function RecDecisionBar({
  model,
  itemId,
  displayName,
  canDecide,
}: {
  model: RecDecisionModel;
  itemId: string;
  displayName: string;
  /**
   * Whether this user may accept/dismiss. Staff lost `recommendation.act` in
   * 20260728012910, and the RPC enforces it — so without this the buttons would
   * render, spin, and come back 403. The refusal note below stays as the
   * backstop for a race (a role changed mid-session), but the common case is
   * that staff never see an action they cannot take.
   */
  canDecide: boolean;
}) {
  const router = useRouter();
  const [busy, setBusy] = useState<'approve' | 'deny' | null>(null);
  const [note, setNote] = useState<string | null>(null);

  const decide = async (action: 'accept' | 'dismiss') => {
    setBusy(action === 'accept' ? 'approve' : 'deny');
    setNote(null);
    let res: Response;
    try {
      res = await fetch(`/api/recommendations/${model.recId}/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        cache: 'no-store',
      });
    } catch {
      setNote('Network error — try again');
      setBusy(null);
      return;
    }
    setBusy(null);
    if (res.status === 403) {
      setNote("Your role can't approve purchases");
      return;
    }
    if (!res.ok) {
      setNote('Something went wrong — try again');
      return;
    }
    router.refresh();
  };

  return (
    <div className="rcard-decision">
      {model.why ? <p className="rcard-decision-why">{model.why}</p> : null}
      {model.savingsLine ? <div className="rcard-decision-savings">{model.savingsLine}</div> : null}

      <div className="rcard-decision-actions">
        {/* A MANUAL_REVIEW_REQUIRED verdict means the card alone isn't enough to
            decide on, so the primary action opens the item's full history
            instead of committing. Approve stays available beside it.
            Review is a read — it stays available to everyone. */}
        {model.primaryAction === 'Review' || !canDecide ? (
          <Link href={`/inventory/${itemId}`} className="pm-btn is-sm rcard-decision-primary">
            Review
          </Link>
        ) : null}
        {canDecide ? (
          <>
            <button
              type="button"
              className={`pm-btn is-sm ${model.primaryAction === 'Approve' ? 'is-primary rcard-decision-primary' : ''}`}
              disabled={busy !== null}
              onClick={() => void decide('accept')}
              aria-label={`Approve buying ${displayName}`}
            >
              {busy === 'approve' ? 'Approving…' : 'Approve'}
            </button>
            <button
              type="button"
              className="pm-btn is-sm"
              disabled={busy !== null}
              onClick={() => void decide('dismiss')}
              aria-label={`Dismiss the recommendation for ${displayName}`}
            >
              {busy === 'deny' ? 'Dismissing…' : 'Not now'}
            </button>
          </>
        ) : null}
      </div>

      {/* Staff can read the recommendation and open the item, but purchasing is
          an admin decision. Say so once, plainly, instead of offering a button
          that 403s. */}
      {!canDecide ? (
        <span className="rcard-decision-note">An owner or manager approves purchases</span>
      ) : null}

      {note ? (
        <span className="rcard-decision-note" role="alert">
          {note}
        </span>
      ) : null}
    </div>
  );
}
