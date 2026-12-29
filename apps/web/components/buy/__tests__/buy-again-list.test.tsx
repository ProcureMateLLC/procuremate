import { describe, it, expect, vi, beforeEach } from 'vitest';
import { render, screen } from '@testing-library/react';
import { renderToStaticMarkup } from 'react-dom/server';
import userEvent from '@testing-library/user-event';
const navigation = vi.hoisted(() => ({ refresh: vi.fn() }));
vi.mock('next/navigation', () => ({ useRouter: () => navigation }));
beforeEach(() => vi.unstubAllGlobals());
import { BuyAgainList } from '../buy-again-list';
import type { BuyAgainLine } from '@/lib/buy/buy-again';

function line(over: Partial<BuyAgainLine> = {}): BuyAgainLine {
  return {
    sourceOrderId: 'rec-1',
    productId: '11111111-1111-4111-8111-111111111111',
    unit: 'each',
    lastPurchase: { currency: 'USD', exponent: 2, amountMinor: '4000' },
    intervalDays: null,
    pinned: false,
    hidden: false,
    scope: 'team',
    evidenceIds: [],
    need: 0,
    qualification: 'Usual purchase; check current need',
    rankingVersion: 'repeat-purchases-v1',
    inventoryItemId: 'item-1',
    displayName: 'Nitrile gloves',
    vendorName: 'Acme Medical',
    vendorWebsite: 'https://acme.test',
    sourceUrl: 'https://acme.test/p/gloves',
    unitPrice: 10,
    quantity: '4',
    lastOrderedAt: '2026-04-02T00:00:00Z',
    timesOrdered: 3,
    ...over,
  };
}

describe('<BuyAgainList>', () => {
  it('keeps server-rendered controls disabled until their handlers are ready', () => {
    const props = { lines: [line()], onAdd: vi.fn(), inCart: () => 0, onScopeChange: vi.fn() };
    const server = document.createElement('div');
    server.innerHTML = renderToStaticMarkup(<BuyAgainList {...props} />);
    const controls = server.querySelectorAll('button, select');
    expect(controls).toHaveLength(5);
    for (const control of controls) expect(control).toBeDisabled();
    render(<BuyAgainList {...props} />);
    expect(screen.getByRole('button', { name: 'Manage hidden' })).toBeEnabled();
    expect(screen.getByRole('combobox', { name: 'Purchase history scope' })).toBeEnabled();
    expect(screen.getByRole('button', { name: 'Buy again' })).toBeEnabled();
  });

  it('persists pin/hide, restores hidden rows, and refreshes after a validated receipt', async () => {
    const fetcher = vi.fn((_url: RequestInfo | URL, init?: RequestInit) => {
      if (typeof init?.body !== 'string') throw new Error('Expected JSON request body');
      const data: unknown = JSON.parse(init.body);
      return Promise.resolve(Response.json({ ok: true, data }));
    });
    vi.stubGlobal('fetch', fetcher);
    render(<BuyAgainList lines={[line()]} onAdd={vi.fn()} inCart={() => 0} />);
    await userEvent.click(screen.getByRole('button', { name: 'Pin' }));
    expect(await screen.findByRole('button', { name: 'Unpin' })).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Hide' }));
    expect(await screen.findByText('No eligible verified purchases yet')).toBeInTheDocument();
    await userEvent.click(screen.getByRole('button', { name: 'Manage hidden' }));
    await userEvent.click(screen.getByRole('button', { name: 'Restore' }));
    await userEvent.click(screen.getByRole('button', { name: 'Show purchases' }));
    expect(screen.getByRole('button', { name: 'Buy again' })).toBeInTheDocument();
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
  it('keeps the previous row visible when a preference write fails', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(Response.json({ ok: false }, { status: 503 })),
    );
    render(<BuyAgainList lines={[line()]} onAdd={vi.fn()} inCart={() => 0} />);
    await userEvent.click(screen.getByRole('button', { name: 'Hide' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('previous setting is unchanged');
    expect(screen.getByRole('button', { name: 'Buy again' })).toBeInTheDocument();
  });
  it('never renders guessed amounts or unknown units as one', () => {
    render(
      <BuyAgainList
        lines={[line({ quantity: null, unit: null, lastPurchase: null, unitPrice: null })]}
        onAdd={vi.fn()}
        inCart={() => 0}
      />,
    );
    expect(screen.getByText('Quantity or unit unknown')).toBeInTheDocument();
    expect(screen.getByText('Latest amount not comparable')).toBeInTheDocument();
  });
  it('says why the row is here — how often, and when last', () => {
    render(<BuyAgainList lines={[line()]} onAdd={vi.fn()} inCart={() => 0} />);
    expect(screen.getByText(/Team verified purchases: 3 · last 2026-04-02/)).toBeInTheDocument();
  });

  it('shows the same vendor, quantity and price as last time', () => {
    render(<BuyAgainList lines={[line()]} onAdd={vi.fn()} inCart={() => 0} />);
    expect(screen.getByText(/Acme Medical/)).toBeInTheDocument();
    expect(screen.getByText('USD 40.00 recorded total')).toBeInTheDocument();
  });

  it('reorders in one click', async () => {
    const onAdd = vi.fn();
    render(<BuyAgainList lines={[line()]} onAdd={onAdd} inCart={() => 0} />);
    await userEvent.click(screen.getByRole('button', { name: 'Buy again' }));
    expect(onAdd).toHaveBeenCalledWith(expect.objectContaining({ inventoryItemId: 'item-1' }));
  });

  it('reports what is already in the cart', () => {
    render(<BuyAgainList lines={[line()]} onAdd={vi.fn()} inCart={() => 1} />);
    expect(screen.getByRole('button', { name: 'In cart (1)' })).toBeInTheDocument();
  });

  it('refuses to render an unsafe product link', () => {
    render(
      <BuyAgainList
        lines={[line({ sourceUrl: 'javascript:alert(1)', vendorWebsite: null })]}
        onAdd={vi.fn()}
        inCart={() => 0}
      />,
    );
    expect(screen.queryByRole('link', { name: 'View' })).not.toBeInTheDocument();
  });

  it('falls back to the vendor site when the order has no product link', () => {
    render(<BuyAgainList lines={[line({ sourceUrl: null })]} onAdd={vi.fn()} inCart={() => 0} />);
    expect(screen.getByRole('link', { name: 'View' })).toHaveAttribute('href', 'https://acme.test');
  });

  it('explains the empty state instead of showing a blank panel', () => {
    render(<BuyAgainList lines={[]} onAdd={vi.fn()} inCart={() => 0} />);
    expect(screen.getByText('No eligible verified purchases yet')).toBeInTheDocument();
  });
});
