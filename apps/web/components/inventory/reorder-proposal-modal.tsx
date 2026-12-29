'use client';
import { useEffect, useState } from 'react';
import { useRouter, useSearchParams } from 'next/navigation';

interface ProposalData {
  id: string;
  inventoryItemId: string;
  itemName: string;
  suggestedValue: number;
  currentReorderPoint: number | null;
  basis: { burnRatePerDay: number | null; leadDays: number; source: string };
}

export function ReorderProposalModal({
  proposalId,
  canManage,
}: {
  proposalId: string;
  /**
   * settings.write — accept/reject call confirm_reorder_threshold /
   * reject_reorder_threshold, both capability-gated, and staff lost that
   * capability in 20260728012910. Without this the buttons 403 on click.
   */
  canManage: boolean;
}) {
  const router = useRouter();
  const search = useSearchParams();
  const [data, setData] = useState<ProposalData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      const res = await fetch(`/api/reorder-proposals/${proposalId}`, { cache: 'no-store' });
      if (cancelled) return;
      if (res.status === 404) {
        setError('Proposal not found — refreshing');
        setTimeout(() => router.refresh(), 600);
        return;
      }
      if (res.status === 409) {
        setError('Already decided — refreshing');
        setTimeout(() => router.refresh(), 600);
        return;
      }
      if (!res.ok) {
        setError('Could not load proposal');
        return;
      }
      const body = (await res.json()) as { data: ProposalData };
      setData(body.data);
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proposalId]);

  const close = () => {
    const next = new URLSearchParams(search.toString());
    next.delete('proposal');
    router.replace(`?${next.toString()}`, { scroll: false });
  };

  const post = async (action: 'accept' | 'reject') => {
    if (!data) return;
    setSubmitting(true);
    setError(null);
    const res = await fetch(`/api/reorder-proposals/${data.id}/${action}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: action === 'accept' ? JSON.stringify({ finalValue: data.suggestedValue }) : undefined,
      cache: 'no-store',
    });
    setSubmitting(false);
    if (res.status === 403) {
      setError('Only owners and managers can decide target level suggestions');
      return;
    }
    if (!res.ok) {
      setError(`Could not ${action} — try again`);
      return;
    }
    close();
    router.refresh();
  };

  const basisText = (() => {
    if (!data) return '';
    const { burnRatePerDay, leadDays } = data.basis;
    return burnRatePerDay != null && burnRatePerDay > 0
      ? `Based on ${burnRatePerDay.toFixed(2)} units/day × ${leadDays}-day lead time + 50% safety buffer`
      : `Based on ${leadDays}-day lead time (not enough usage history for burn rate)`;
  })();

  if (error && !data) {
    return (
      <Backdrop onClose={close}>
        <Card>
          <p style={{ fontSize: 13, color: 'var(--pm-ink-3)' }}>{error}</p>
        </Card>
      </Backdrop>
    );
  }

  if (!data) {
    return (
      <Backdrop onClose={close}>
        <Card>
          <div style={{ padding: 20, fontSize: 13 }}>Loading…</div>
        </Card>
      </Backdrop>
    );
  }

  return (
    <Backdrop onClose={close}>
      <Card>
        <h3 style={{ margin: '0 0 4px' }}>Reorder suggestion</h3>
        <div style={{ fontWeight: 600, marginBottom: 12 }}>{data.itemName}</div>

        <table style={{ fontSize: 14, width: '100%', marginBottom: 14 }}>
          <tbody>
            {data.currentReorderPoint != null ? (
              <tr>
                <td style={{ color: 'var(--pm-ink-3)', paddingRight: 12, paddingBottom: 6 }}>
                  Current threshold
                </td>
                <td style={{ fontWeight: 600 }}>{data.currentReorderPoint} units</td>
              </tr>
            ) : null}
            <tr>
              <td style={{ color: 'var(--pm-ink-3)', paddingRight: 12, paddingBottom: 6 }}>
                Suggested threshold
              </td>
              <td style={{ fontWeight: 700, color: 'var(--pm-navy)' }}>
                {data.suggestedValue} units
              </td>
            </tr>
          </tbody>
        </table>

        <div
          style={{
            fontSize: 12,
            color: 'var(--pm-ink-3)',
            background: 'var(--pm-bg-2, #f5f5f5)',
            borderRadius: 6,
            padding: '8px 10px',
            marginBottom: 16,
          }}
        >
          {basisText}
        </div>

        {error ? (
          <div style={{ color: 'var(--pm-err)', fontSize: 13, marginBottom: 12 }}>{error}</div>
        ) : null}

        {canManage ? (
          <div style={{ display: 'flex', gap: 8, justifyContent: 'space-between' }}>
            <button
              type="button"
              className="pm-btn"
              onClick={() => void post('reject')}
              disabled={submitting}
            >
              Reject
            </button>
            <button
              type="button"
              className="pm-btn is-primary"
              onClick={() => void post('accept')}
              disabled={submitting}
            >
              Set target level
            </button>
          </div>
        ) : (
          // The proposal itself is still worth reading; only the decision is
          // an admin one.
          <div style={{ fontSize: 12.5, color: 'var(--pm-ink-3)' }}>
            An owner or manager accepts or rejects a target level.
          </div>
        )}
      </Card>
    </Backdrop>
  );
}

function Backdrop({ children, onClose }: { children: React.ReactNode; onClose: () => void }) {
  return (
    <div
      onClick={onClose}
      style={{
        position: 'fixed',
        inset: 0,
        background: 'rgba(0,0,0,.42)',
        zIndex: 60,
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        padding: 20,
      }}
    >
      <div onClick={(e) => e.stopPropagation()} style={{ width: '100%', maxWidth: 420 }}>
        {children}
      </div>
    </div>
  );
}

function Card({ children }: { children: React.ReactNode }) {
  return (
    <div className="pm-card" style={{ padding: 22, background: 'var(--pm-card-bg, #fff)' }}>
      {children}
    </div>
  );
}
