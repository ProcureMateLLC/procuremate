import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileInvoicesPage,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import { loadInvoices } from '../../../lib/api/invoices';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../../lib/query/query-key';
import { InvoicesScreen } from '../invoices-screen';

jest.mock('../../../lib/api/invoices', () => ({
  loadInvoices: jest.fn(),
  loadInvoiceDetail: jest.fn(),
}));

// The real card's file-photo path runs through the AsyncStorage-backed
// offline queue (lib/offline/runtime-invoice-queue.ts) whenever `scope` is
// passed, which the screen always does — driving that here would mean
// mocking connectivity + persistent storage just to prove prop threading.
// Mock the card instead and assert the screen wires onOpenInvoice through to
// it, the way it already does onFile/scope.
jest.mock('../invoice-intake-card', () => {
  const { Text, TouchableOpacity } = jest.requireActual('react-native');
  return {
    InvoiceIntakeCard: ({ onOpenInvoice }: { onOpenInvoice?: (invoiceId: string) => void }) => (
      <TouchableOpacity
        accessibilityRole="button"
        onPress={() => onOpenInvoice?.('mocked-invoice-id')}
      >
        <Text>Match 1 line</Text>
      </TouchableOpacity>
    ),
  };
});

const loadInvoicesMock = jest.mocked(loadInvoices);
const invoiceId = '11111111-1111-4111-8111-111111111111';
const userId = '33333333-3333-4333-8333-333333333333';
const organizationId = '44444444-4444-4444-8444-444444444444';
const bootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: userId, email: 'alex@example.com' },
  organization: { id: organizationId, name: 'Harbor', vertical: 'homeless_shelter' },
  role: 'staff',
  onboarding: { state: 'ready', organizationId },
  capabilities: {
    review_decision: false,
    atomic_scan_commit: false,
    atomic_receiving: false,
    push_ios: false,
    request_actions: false,
    internal_transfer: false,
    web_handoff: true,
    invoice_approval: false,
    onboarding_capture: false,
    item_edit: false,
  },
  unreadNotifications: 0,
  serverTime: '2026-07-31T12:00:00.000Z',
} as const satisfies MobileBootstrap;
const page: MobileInvoicesPage = {
  items: [
    {
      id: invoiceId,
      vendorName: 'Sysco',
      invoiceDate: '2026-07-30',
      totalAmount: 42.5,
      kind: 'invoice',
      ocrStatus: 'complete',
      reviewStatus: 'pending',
      paid: false,
      lineCount: 2,
      createdAt: '2026-07-30T14:58:00.000Z',
    },
    {
      id: '22222222-2222-4222-8222-222222222222',
      vendorName: 'Uline',
      invoiceDate: null,
      totalAmount: null,
      kind: 'receipt',
      ocrStatus: 'complete',
      reviewStatus: 'approved',
      paid: true,
      lineCount: 0,
      createdAt: '2026-07-29T12:00:00.000Z',
    },
  ],
  truncated: false,
};
const clients = new Set<QueryClient>();

beforeEach(() => loadInvoicesMock.mockReset());
afterEach(() => {
  for (const client of clients) client.clear();
  clients.clear();
});

it('shows action-oriented source-backed totals and opens exact invoice records', async () => {
  const onInvoicePress = jest.fn();
  loadInvoicesMock.mockResolvedValue(page);
  await renderInvoices({ onInvoicePress });

  expect(await screen.findByText('1')).toBeTruthy();
  expect(screen.getByText('needs review')).toBeTruthy();
  expect(screen.getAllByText('42.50')).toHaveLength(2);
  expect(screen.getByText('outstanding total')).toBeTruthy();
  expect(screen.getByText('Sysco')).toBeTruthy();
  expect(screen.getByText('Needs review')).toBeTruthy();
  expect(screen.getByText('Unpaid · 2 lines')).toBeTruthy();
  expect(screen.getByText('Amount not detected')).toBeTruthy();
  expect(screen.queryByText(/purchase order|payment method|due date/i)).toBeNull();

  await fireEvent.press(screen.getByRole('button', { name: /Sysco/ }));
  expect(onInvoicePress).toHaveBeenCalledWith(invoiceId);
  // The web invoice pages are deleted; the screen offers no web continuation.
  expect(screen.queryByRole('button', { name: /web/i })).toBeNull();
});

// A part-matched invoice must send the person to match its lines on the
// detail screen, not back to re-photographing it (which would silently file
// a duplicate). InvoiceIntakeCard is mocked above (its own tests in
// invoice-intake-card.test.tsx cover the "Match N lines" button and copy in
// full) — this proves the screen actually threads onInvoicePress through as
// the card's onOpenInvoice, the same way it already threads scope.
it('wires the intake card so matching a part-matched invoice opens its detail', async () => {
  loadInvoicesMock.mockResolvedValue(page);
  const onInvoicePress = jest.fn();
  await renderInvoices({
    onInvoicePress,
    bootstrapOverride: {
      ...bootstrap,
      capabilities: { ...bootstrap.capabilities, invoice_approval: true },
    },
  });

  await screen.findByRole('button', { name: 'Match 1 line' });
  await fireEvent.press(screen.getByRole('button', { name: 'Match 1 line' }));
  expect(onInvoicePress).toHaveBeenCalledWith('mocked-invoice-id');
});

it('renders healthy empty, bounded, offline retry, and retained stale states', async () => {
  loadInvoicesMock.mockResolvedValueOnce({ items: [], truncated: false });
  const empty = await renderInvoices();
  expect(await screen.findByText('No invoices yet')).toBeTruthy();
  expect(screen.getByText('Invoices created in ProcureMate will appear here.')).toBeTruthy();
  await empty.view.unmount();

  loadInvoicesMock.mockResolvedValueOnce({ ...page, truncated: true });
  const bounded = await renderInvoices();
  expect(await screen.findByText('Showing the 100 most recent invoices')).toBeTruthy();
  // The web invoice pages are deleted; the truncated panel offers no web continuation.
  expect(screen.queryByText(/web/i)).toBeNull();
  await bounded.view.unmount();

  loadInvoicesMock
    .mockRejectedValueOnce({ kind: 'offline', message: 'You appear to be offline' })
    .mockResolvedValueOnce(page);
  const recovered = await renderInvoices();
  expect(await screen.findByText("You're offline")).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(await screen.findByText('Sysco')).toBeTruthy();
  await recovered.view.unmount();

  loadInvoicesMock
    .mockResolvedValueOnce(page)
    .mockRejectedValueOnce({ kind: 'server', status: 503, message: 'Invoices unavailable' });
  const stale = await renderInvoices();
  expect(await screen.findByText('Sysco')).toBeTruthy();
  await act(async () => {
    await stale.queryClient.refetchQueries({
      queryKey: mobileProductQueryKey({ userId, organizationId }, 'invoices'),
    });
  });
  expect(await screen.findByText('Invoices may be out of date')).toBeTruthy();
  expect(screen.getByText('Sysco')).toBeTruthy();
});

async function renderInvoices({
  onInvoicePress = jest.fn(),
  bootstrapOverride = bootstrap,
}: {
  onInvoicePress?: (invoiceId: string) => void;
  bootstrapOverride?: ReadyMobileBootstrap;
} = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  const view = await render(
    <InvoicesScreen
      bootstrap={bootstrapOverride}
      onBack={jest.fn()}
      onInvoicePress={onInvoicePress}
    />,
    { wrapper: Wrapper },
  );
  return { queryClient, view };
}
