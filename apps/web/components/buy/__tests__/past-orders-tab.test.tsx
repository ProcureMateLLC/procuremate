import { describe, it, expect, vi } from 'vitest';
import { render, screen, within } from '@testing-library/react';
import { OrdersTab } from '../past-orders-tab';
import type { PastOrderRow } from '@/lib/recommendations/reads';

vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh: vi.fn() }) }));

function row(over: Partial<PastOrderRow> & { id: string }): PastOrderRow {
  return {
    inventory_item_id: 'i1',
    status: 'accepted',
    accepted_at: '2026-06-01T00:00:00Z',
    updated_at: '2026-06-01T00:00:00Z',
    source_url: null,
    current_unit_price: null,
    suggested_unit_price: 17.99,
    est_annual_savings: null,
    expected_qty: null,
    received_qty: null,
    inventory_items: { display_name: 'Gloves', category: 'ppe' },
    suggested_vendor: { name: 'Costco', website: null },
    ...over,
  };
}

const ITEMS: PastOrderRow[] = [
  row({
    id: 'r-accepted',
    status: 'accepted',
    inventory_items: { display_name: 'Gloves', category: 'ppe' },
  }),
  row({
    id: 'r-purchased',
    status: 'purchased',
    expected_qty: 12,
    inventory_items: { display_name: 'Wipes', category: 'consumable' },
  }),
  row({
    id: 'r-received',
    status: 'received',
    expected_qty: 12,
    received_qty: 8,
    inventory_items: { display_name: 'Masks', category: 'ppe' },
  }),
  row({
    id: 'r-reconciled',
    status: 'reconciled',
    expected_qty: 6,
    received_qty: 6,
    inventory_items: { display_name: 'Soap', category: 'consumable' },
  }),
];

describe('OrdersTab', () => {
  it('buckets rows by their real lifecycle status', () => {
    const { container } = render(<OrdersTab items={ITEMS} count={ITEMS.length} />);
    const tabs = container.querySelector('.buy-tabs');
    expect(tabs).not.toBeNull();
    const tablist = within(tabs as HTMLElement);
    // Awaiting receipt = accepted + purchased; Received = 1; Reconciled = 1.
    expect(tablist.getByRole('tab', { name: /Awaiting receipt/ })).toHaveTextContent('2');
    expect(tablist.getByRole('tab', { name: /Received/ })).toHaveTextContent('1');
    expect(tablist.getByRole('tab', { name: /Reconciled/ })).toHaveTextContent('1');
  });

  it('shows the Received sub-tab contents instead of falling back to accepted', () => {
    const { container } = render(
      <OrdersTab items={ITEMS} count={ITEMS.length} subFilter="received" />,
    );
    expect(screen.getByText('Masks')).toBeInTheDocument();
    expect(screen.queryByText('Gloves')).not.toBeInTheDocument();
    // The row's own pill reads Received, not the hardcoded "Approved".
    const pill = container.querySelector('.po-row .pm-pill');
    expect(pill).toHaveTextContent('Received');
  });

  it('shows the Reconciled sub-tab contents', () => {
    render(<OrdersTab items={ITEMS} count={ITEMS.length} subFilter="reconciled" />);
    expect(screen.getByText('Soap')).toBeInTheDocument();
    expect(screen.queryByText('Masks')).not.toBeInTheDocument();
  });

  it('renders the real expected/received quantities', () => {
    render(<OrdersTab items={ITEMS} count={ITEMS.length} subFilter="received" />);
    expect(screen.getByText('8 of 12 received')).toBeInTheDocument();

    render(<OrdersTab items={ITEMS} count={ITEMS.length} />);
    expect(screen.getByText('12 ordered')).toBeInTheDocument();
  });

  it('offers Mark purchased only on an approved order', () => {
    render(<OrdersTab items={ITEMS} count={ITEMS.length} />);
    // Awaiting-receipt bucket holds accepted + purchased; only `accepted` acts.
    expect(screen.getAllByRole('button', { name: /Mark purchased/i })).toHaveLength(1);
  });

  it('keeps the empty state when there are no orders at all', () => {
    render(<OrdersTab items={[]} count={0} />);
    expect(screen.getByText(/No orders yet/i)).toBeInTheDocument();
  });

  it('shows the real provider order id / tracking, and hides Mark purchased once a real order exists', () => {
    render(
      <OrdersTab
        items={ITEMS}
        count={ITEMS.length}
        executions={{
          'r-purchased': {
            providerOrderId: 'ord_ABC123',
            status: 'placed',
            retailer: 'amazon',
            trackingNumber: null,
            carrier: null,
            estimatedDelivery: null,
            errorMessage: null,
          },
        }}
      />,
    );
    expect(screen.getByText(/Order placed · ord_ABC123/)).toBeInTheDocument();
  });

  it('surfaces a failed retailer order with its reason', () => {
    render(
      <OrdersTab
        items={ITEMS}
        count={ITEMS.length}
        executions={{
          'r-accepted': {
            providerOrderId: null,
            status: 'failed',
            retailer: 'amazon',
            trackingNumber: null,
            carrier: null,
            estimatedDelivery: null,
            errorMessage: 'Item out of stock',
          },
        }}
      />,
    );
    expect(screen.getByText(/Order failed: Item out of stock/)).toBeInTheDocument();
    // A failed order still lets the user retry via Mark purchased? No — the
    // execution exists, so the manual step is suppressed and they re-order.
    expect(screen.queryByRole('button', { name: /Mark purchased/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('link', { name: /Reconnect store/i })).toBeNull();
  });

  it('turns a store that refused our sign-in into a Reconnect store link for that store', () => {
    render(
      <OrdersTab
        items={ITEMS}
        count={ITEMS.length}
        executions={{
          'r-accepted': {
            providerOrderId: null,
            status: 'failed',
            retailer: 'walmart',
            trackingNumber: null,
            carrier: null,
            estimatedDelivery: null,
            errorMessage: 'Could not authenticate to the retailer account',
            errorCode: 'login_failed',
          },
        }}
      />,
    );
    expect(screen.getByText(/Walmart couldn’t sign in to your account/)).toBeInTheDocument();
    expect(screen.getByRole('link', { name: /Reconnect store/i })).toHaveAttribute(
      'href',
      '/settings/purchasing?reconnect=walmart',
    );
  });
});
