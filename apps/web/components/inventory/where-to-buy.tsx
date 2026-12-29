'use client';

import Link from 'next/link';
import { useState } from 'react';
import { useRouter } from 'next/navigation';
import { RemovePriceButton } from '@/components/inventory/vendor-price-form';
import { buyLinkFor } from '@/lib/buy/issue-links';
import { checkCostLine, WATCH_SCHEDULE_LINE } from '@/lib/pricing/price-watch';
import type { WatchedStore, WatchedStoresView } from '@/lib/pricing/watched-stores-load';

/**
 * "Where to buy" on the item page (PM-540): the product's store prices, from
 * every room that stocks it, with how fresh each one is, and — for owners and
 * managers with Restock — which stores the weekly sweep re-prices. Replaces the
 * old "Price comparison · live prices" list: nothing here is live, and every
 * price shows when it was found.
 */
export function WhereToBuy({
  itemId,
  productName,
  view,
  canManage,
  restockEnabled,
}: {
  itemId: string;
  /** For the empty state's Buy board link. */
  productName: string;
  /** 'unavailable' when the prices could not be read — never shown as "none". */
  view: WatchedStoresView | 'unavailable';
  /** Owner/manager with Restock on: may choose watched stores. */
  canManage: boolean;
  restockEnabled: boolean;
}) {
  if (view === 'unavailable') {
    return (
      <section className="pm-card is-white" style={{ marginBottom: 18, padding: '14px 18px' }}>
        <span style={{ fontSize: 13, color: 'var(--pm-ink-3)' }}>
          Store prices couldn&apos;t load. Refresh to try again.
        </span>
      </section>
    );
  }
  if (view.stores.length === 0) {
    return (
      <section className="pm-card is-white" style={{ marginBottom: 18, padding: '14px 18px' }}>
        <span style={{ fontSize: 13, color: 'var(--pm-ink-3)' }}>
          No store prices yet.{' '}
          {restockEnabled ? (
            <Link href={buyLinkFor({ productName })} style={{ color: 'var(--pm-accent)' }}>
              Find store prices on the Buy board →
            </Link>
          ) : null}
        </span>
      </section>
    );
  }
  return (
    <StoreList
      itemId={itemId}
      view={view}
      editable={canManage && restockEnabled}
      canManage={canManage}
    />
  );
}

function StoreList({
  itemId,
  view,
  editable,
  canManage,
}: {
  itemId: string;
  view: WatchedStoresView;
  editable: boolean;
  canManage: boolean;
}) {
  const router = useRouter();
  const initial = view.stores.filter((s) => s.watching).map((s) => s.vendorId);
  const [saved, setSaved] = useState<string[]>(initial);
  const [chosen, setChosen] = useState<ReadonlySet<string>>(() => new Set(initial));
  const [saving, setSaving] = useState(false);
  const [status, setStatus] = useState<{ kind: 'saved' | 'error'; text: string } | null>(null);

  const changed = chosen.size !== saved.length || saved.some((id) => !chosen.has(id));
  const anyWatched = view.hiddenWatchedVendorIds.length > 0 || view.stores.some((s) => s.watching);

  const toggle = (vendorId: string) => {
    setStatus(null);
    setChosen((prev) => {
      const next = new Set(prev);
      if (next.has(vendorId)) next.delete(vendorId);
      else next.add(vendorId);
      return next;
    });
  };

  const save = async () => {
    // The whole set: the chosen stores shown here plus those watched for the
    // product without a price on this row, which would otherwise be switched off.
    const shown = view.stores.map((s) => s.vendorId).filter((id) => chosen.has(id));
    const vendorIds = [...shown, ...view.hiddenWatchedVendorIds];
    setSaving(true);
    setStatus(null);
    try {
      const res = await fetch(`/api/inventory/${itemId}/watched-stores`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ vendorIds }),
      });
      const body = (await res.json().catch(() => null)) as {
        ok?: boolean;
        data?: { watchedVendorIds?: string[] };
        error?: { message?: string };
      } | null;
      if (!res.ok || !body?.ok) {
        setStatus({ kind: 'error', text: body?.error?.message ?? "Couldn't save. Try again." });
        return;
      }
      // Show what the database now watches, not what was asked for.
      const watched = new Set(body.data?.watchedVendorIds ?? []);
      const nowWatched = view.stores.map((s) => s.vendorId).filter((id) => watched.has(id));
      setSaved(nowWatched);
      setChosen(new Set(nowWatched));
      setStatus({ kind: 'saved', text: 'Watched stores saved.' });
      router.refresh();
    } catch {
      setStatus({ kind: 'error', text: "Couldn't save. Try again." });
    } finally {
      setSaving(false);
    }
  };

  const count = view.stores.length;
  return (
    <section className="pm-card is-white" style={{ marginBottom: 18 }}>
      <div
        style={{
          fontSize: 16,
          fontWeight: 700,
          marginBottom: 14,
          display: 'flex',
          alignItems: 'center',
          gap: 10,
        }}
      >
        <span>Where to buy</span>
        <span style={{ fontSize: 12, fontWeight: 400, color: 'var(--pm-ink-3)' }}>
          {count} store{count !== 1 ? 's' : ''}
        </span>
      </div>
      <div style={{ display: 'flex', flexDirection: 'column', gap: 1 }}>
        {view.stores.map((s, i) => (
          <StoreRow
            key={s.priceId}
            itemId={itemId}
            store={s}
            best={i === 0}
            last={i === count - 1}
            editable={editable}
            canManage={canManage}
            checked={chosen.has(s.vendorId)}
            onToggle={() => toggle(s.vendorId)}
          />
        ))}
      </div>

      {editable || anyWatched ? (
        <div style={{ marginTop: 12, fontSize: 12, color: 'var(--pm-ink-3)' }}>
          <div>{WATCH_SCHEDULE_LINE}</div>
          {editable ? <div>{checkCostLine(view.checkCostMicros)}</div> : null}
        </div>
      ) : null}

      {editable ? (
        <div style={{ marginTop: 12, display: 'flex', alignItems: 'center', gap: 12 }}>
          <button
            type="button"
            className="pm-btn is-primary"
            disabled={!changed || saving}
            onClick={() => void save()}
          >
            {saving ? 'Saving…' : 'Save watched stores'}
          </button>
          {status?.kind === 'saved' ? (
            <span role="status" style={{ fontSize: 12, color: 'var(--pm-ink-3)' }}>
              {status.text}
            </span>
          ) : null}
          {status?.kind === 'error' ? (
            <span role="alert" style={{ fontSize: 12, color: 'var(--pm-err)' }}>
              {status.text}
            </span>
          ) : null}
        </div>
      ) : null}
    </section>
  );
}

function StoreRow({
  itemId,
  store: s,
  best,
  last,
  editable,
  canManage,
  checked,
  onToggle,
}: {
  itemId: string;
  store: WatchedStore;
  best: boolean;
  last: boolean;
  editable: boolean;
  canManage: boolean;
  checked: boolean;
  onToggle: () => void;
}) {
  const failed = s.freshness.tier === 'failed';
  return (
    <div
      data-store-row
      style={{
        display: 'flex',
        alignItems: 'center',
        gap: 12,
        padding: '10px 0',
        borderBottom: last ? 'none' : '1px solid var(--pm-line-soft)',
      }}
    >
      {best ? (
        <span
          style={{
            fontSize: 10,
            fontWeight: 700,
            background: 'var(--pm-aqua-tint)',
            color: 'var(--pm-navy)',
            borderRadius: 4,
            padding: '2px 6px',
            whiteSpace: 'nowrap',
          }}
        >
          BEST
        </span>
      ) : (
        <div style={{ width: 36 }} />
      )}
      <div style={{ flex: 1, minWidth: 0 }}>
        <span style={{ fontWeight: 600, fontSize: 13 }}>{s.vendorName}</span>
        {s.verifyBeforeOrdering && (
          <span style={{ marginLeft: 6, fontSize: 11, color: 'var(--pm-warn)' }}>verify first</span>
        )}
        {!editable && s.watching ? (
          <span className="pm-pill is-aqua" style={{ marginLeft: 6 }}>
            Watching
          </span>
        ) : null}
        <div
          style={{
            fontSize: 11,
            color: failed ? 'var(--pm-warn)' : 'var(--pm-ink-3)',
            marginTop: 2,
          }}
        >
          {s.freshness.label}
        </div>
        {failed && s.freshness.detail ? (
          <div style={{ fontSize: 11, color: 'var(--pm-ink-3)' }}>
            {s.freshness.detail}
            {s.freshness.failureReason === 'credit_exhausted' && canManage ? (
              <>
                {' '}
                <Link href="/settings/ai-usage" style={{ color: 'var(--pm-accent)' }}>
                  Add AI credit
                </Link>
              </>
            ) : null}
          </div>
        ) : null}
      </div>
      <div style={{ textAlign: 'right', minWidth: 80 }}>
        {/* Headline the pack price the user actually pays, not the per-piece price. */}
        <div style={{ fontSize: 16, fontWeight: 700, letterSpacing: '-0.02em' }}>
          ${s.packTotal.toFixed(2)}
        </div>
        <div style={{ fontSize: 11, color: 'var(--pm-ink-3)' }}>
          {s.packSize > 1
            ? `$${s.unitPrice.toFixed(2)}/ea · ${s.packSize}-pack`
            : `$${s.unitPrice.toFixed(2)}/ea`}
          {s.shipping > 0 ? ` + $${s.shipping.toFixed(2)} ship` : ''}
        </div>
      </div>
      {editable ? (
        <label
          style={{
            display: 'flex',
            alignItems: 'center',
            gap: 4,
            fontSize: 12,
            color: 'var(--pm-ink-2)',
            whiteSpace: 'nowrap',
          }}
        >
          <input
            type="checkbox"
            checked={checked}
            onChange={onToggle}
            aria-label={`Watch ${s.vendorName}`}
          />
          Watch
        </label>
      ) : null}
      <a
        href={s.sourceUrl}
        target="_blank"
        rel="noopener noreferrer"
        style={{ fontSize: 12, color: 'var(--pm-accent)', whiteSpace: 'nowrap' }}
      >
        View →
      </a>
      {/* A price found for this product in another room is not this row's to delete. */}
      {s.removable ? <RemovePriceButton itemId={itemId} priceId={s.priceId} /> : null}
    </div>
  );
}
