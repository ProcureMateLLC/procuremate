import Link from 'next/link';
import type { PastOrderRow } from '@/lib/recommendations/reads';
import type { OrderExecution } from '@/lib/buy/order-execution-load';
import { safeHttpUrl, safeVendorWebsite } from '@/lib/buy/safe-url';
import { isOrderableRetailer, retailerLabel } from '@/lib/ordering/retailer';
import { isStoreSignInFailure } from '@/lib/ordering/status';
import { CategoryIcon, categoryKeyFor } from '@/components/inventory/category-icon';
import { OrderStatusPill } from './order-status-pill';
import { MarkPurchasedButton } from './mark-purchased-button';
import {
  ORDER_BUCKETS,
  orderBucket,
  lifecycleActions,
  type OrderBucket,
} from '@/lib/buy/order-lifecycle';

interface Props {
  items: PastOrderRow[];
  count: number;
  /** Selected sub-filter from the URL (`?ostatus=`); defaults to awaiting receipt. */
  subFilter?: string;
  /** Retailer-order execution keyed by recommendation id (empty when unordered). */
  executions?: Record<string, OrderExecution>;
}

/** Short, human status for a retailer order underway. */
function executionLine(
  exec: OrderExecution,
): { text: string; tone: 'muted' | 'err'; reconnectHref?: string } | null {
  // The store refused the connected account: the fix is signing in again, so
  // that is what the row offers, not the provider's sentence.
  if (exec.status === 'failed' && isStoreSignInFailure(exec.errorCode)) {
    const store = isOrderableRetailer(exec.retailer) ? retailerLabel(exec.retailer) : 'The store';
    return {
      text: `Order failed: ${store} couldn’t sign in to your account.`,
      tone: 'err',
      reconnectHref: `/settings/purchasing?reconnect=${encodeURIComponent(exec.retailer)}`,
    };
  }
  if (exec.status === 'failed' || exec.status === 'cancelled') {
    return {
      text: exec.errorMessage
        ? `Order ${exec.status}: ${exec.errorMessage}`
        : `Order ${exec.status}`,
      tone: 'err',
    };
  }
  if (exec.trackingNumber) {
    const carrier = exec.carrier ? `${exec.carrier} ` : '';
    return { text: `${carrier}${exec.trackingNumber}`, tone: 'muted' };
  }
  if (exec.providerOrderId) {
    return { text: `Order placed · ${exec.providerOrderId}`, tone: 'muted' };
  }
  return { text: 'Order placing…', tone: 'muted' };
}

const BUCKET_IDS = ORDER_BUCKETS.map((b) => b.id);

function resolveBucket(subFilter: string | undefined): OrderBucket {
  return BUCKET_IDS.includes(subFilter as OrderBucket)
    ? (subFilter as OrderBucket)
    : 'awaiting_receipt';
}

function capitalize(s: string): string {
  return s.charAt(0).toUpperCase() + s.slice(1);
}

function formatDate(iso: string | null): string {
  if (!iso) return '—';
  return new Date(iso).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function buildProductLink(
  sourceUrl: string | null,
  vendorWebsite: string | null,
  vendorName: string,
  itemName: string,
): { url: string; label: string } | null {
  const safeSource = safeHttpUrl(sourceUrl);
  if (safeSource) return { url: safeSource, label: 'View product ↗' };
  const safeVendor = safeVendorWebsite(vendorWebsite);
  if (safeVendor) {
    const base = safeVendor.replace(/\/$/, '');
    return {
      url: `${base}/search?q=${encodeURIComponent(itemName)}`,
      label: `Search ${vendorName} ↗`,
    };
  }
  return null;
}

export function OrdersTab({ items, count, subFilter, executions = {} }: Props) {
  if (count === 0) {
    return (
      <div
        style={{ padding: '40px 0', textAlign: 'center', color: 'var(--pm-ink-3)', fontSize: 14 }}
      >
        No orders yet — <strong>Approve</strong> a recommendation to start tracking it here.
      </div>
    );
  }

  // The row's own lifecycle status drives the sub-tab it lands in — the pure
  // `orderBucket` helper is the only place that mapping lives.
  const active = resolveBucket(subFilter);
  const counts: Record<OrderBucket, number> = {
    awaiting_receipt: 0,
    received: 0,
    reconciled: 0,
  };
  for (const r of items) {
    const b = orderBucket(r.status);
    if (b) counts[b] += 1;
  }
  const visible = items.filter((r) => orderBucket(r.status) === active);

  return (
    <section>
      {/* Sub-filter tabs — same segmented control as the top Buy tabs. */}
      <div
        className="buy-tabs"
        role="tablist"
        aria-label="Order status"
        style={{ marginBottom: 14 }}
      >
        {ORDER_BUCKETS.map((b) => (
          <Link
            key={b.id}
            href={`?tab=past-orders&ostatus=${b.id}`}
            role="tab"
            aria-selected={active === b.id}
            className={`buy-tab ${active === b.id ? 'is-active' : ''}`}
          >
            {b.label}
            {counts[b.id] > 0 ? <span className="buy-tab-count">{counts[b.id]}</span> : null}
          </Link>
        ))}
      </div>

      {visible.length === 0 ? (
        <div
          style={{ padding: '32px 0', textAlign: 'center', color: 'var(--pm-ink-3)', fontSize: 14 }}
        >
          Nothing {ORDER_BUCKETS.find((b) => b.id === active)?.label.toLowerCase()} yet.
        </div>
      ) : (
        <div
          className="pm-card"
          style={{ padding: 0, overflow: 'hidden', background: 'var(--pm-elev)' }}
        >
          {/* Header row — same uppercase label treatment as the Inventory list. */}
          <div className="po-head">
            <div />
            <div>Item</div>
            <div>Vendor</div>
            <div style={{ textAlign: 'right' }}>Cost</div>
            <div style={{ textAlign: 'right' }}>Status</div>
          </div>

          {visible.map((item) => {
            const displayName =
              item.selected_product?.displayName ?? item.inventory_items?.display_name ?? '—';
            const category = item.inventory_items?.category ?? null;
            const vendorName = item.suggested_vendor?.name ?? '—';
            const vendorWebsite = item.suggested_vendor?.website ?? null;
            const productLink = buildProductLink(
              item.source_url,
              vendorWebsite,
              vendorName,
              displayName,
            );
            const status = item.status;
            const exec = executions[item.id];
            const execLine = exec ? executionLine(exec) : null;
            // If a real retailer order was placed, the human "Mark purchased"
            // step is redundant — the order already advanced the lifecycle.
            const canMarkPurchased = !exec && lifecycleActions(status).includes('mark-purchased');
            // Ordered vs received, straight off the lifecycle columns.
            const qtyLine =
              item.received_qty != null
                ? `${item.received_qty}${item.expected_qty != null ? ` of ${item.expected_qty}` : ''} received`
                : item.expected_qty != null
                  ? `${item.expected_qty} ordered`
                  : null;

            return (
              <div key={item.id} className="po-row">
                {/* Lead category icon — matches the Inventory list's row thumb. */}
                <span className="pm-thumb" style={{ color: 'var(--pm-ink-2)' }}>
                  <CategoryIcon id={categoryKeyFor(category, displayName)} size={22} />
                </span>

                {/* Item */}
                <div style={{ minWidth: 0 }}>
                  <Link
                    href={`/inventory/${item.inventory_item_id}`}
                    style={{ fontWeight: 600, color: 'var(--pm-ink)', textDecoration: 'none' }}
                  >
                    {displayName}
                  </Link>
                  {item.selected_product ? (
                    <p className="pm-muted">
                      {item.selected_product.title} · {item.selected_product.packSize}{' '}
                      {item.selected_product.unit} per listing
                    </p>
                  ) : null}
                  {category ? (
                    <div style={{ fontSize: 12, color: 'var(--pm-ink-3)', marginTop: 2 }}>
                      {capitalize(category)}
                    </div>
                  ) : null}
                </div>

                {/* Vendor · Product · in-platform order status */}
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3, minWidth: 0 }}>
                  <span style={{ color: 'var(--pm-ink-2)', fontSize: 13 }}>{vendorName}</span>
                  {productLink ? (
                    <a
                      href={productLink.url}
                      target="_blank"
                      rel="noopener noreferrer"
                      style={{ fontSize: 12, color: 'var(--pm-aqua-deep)', textDecoration: 'none' }}
                    >
                      {productLink.label}
                    </a>
                  ) : null}
                  {execLine ? (
                    <span
                      style={{
                        fontSize: 12,
                        color: execLine.tone === 'err' ? 'var(--pm-err)' : 'var(--pm-ink-3)',
                      }}
                    >
                      {execLine.text}
                    </span>
                  ) : null}
                  {execLine?.reconnectHref ? (
                    <Link href={execLine.reconnectHref} className="restock-inline-link">
                      Reconnect store
                    </Link>
                  ) : null}
                </div>

                {/* Cost + ordered/received quantity */}
                <div
                  style={{
                    textAlign: 'right',
                    fontSize: 13,
                    fontWeight: 600,
                    color: 'var(--pm-ink)',
                  }}
                >
                  ${item.suggested_unit_price.toFixed(2)}/unit
                  {qtyLine ? (
                    <div
                      style={{
                        fontSize: 11,
                        fontWeight: 500,
                        color: 'var(--pm-ink-3)',
                        marginTop: 2,
                      }}
                    >
                      {qtyLine}
                    </div>
                  ) : null}
                </div>

                {/* Status — lifecycle chip, ordered date, and the one action */}
                <div
                  style={{
                    display: 'flex',
                    flexDirection: 'column',
                    alignItems: 'flex-end',
                    gap: 4,
                  }}
                >
                  <OrderStatusPill status={status} />
                  <span style={{ fontSize: 11, color: 'var(--pm-ink-3)' }}>
                    {formatDate(item.accepted_at)}
                  </span>
                  {canMarkPurchased ? <MarkPurchasedButton recId={item.id} /> : null}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {count > items.length ? (
        <div
          style={{
            padding: '10px 0',
            fontSize: 12,
            color: 'var(--pm-ink-3)',
            textAlign: 'right',
          }}
        >
          Showing {items.length} of {count}
        </div>
      ) : null}
    </section>
  );
}
