import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileInvoiceDetail,
  type MobileInvoicesPage,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { fireEvent, render, screen } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import InvoiceDetailRoute from '../../../../app/invoices/[invoiceId]';
import InvoicesRoute from '../../../../app/invoices';
import { loadInvoiceDetail, loadInvoices } from '../../../lib/api/invoices';

let mockParams: Record<string, string | string[] | undefined> = {};
let mockCanGoBack = true;
const mockBack = jest.fn();
const mockPush = jest.fn();
const mockReplace = jest.fn();

jest.mock('expo-router', () => ({
  useLocalSearchParams: () => mockParams,
  useRouter: () => ({
    back: mockBack,
    canGoBack: () => mockCanGoBack,
    push: mockPush,
    replace: mockReplace,
  }),
}));

let mockSessionState: Readonly<{ status: string; bootstrap?: MobileBootstrap }>;
jest.mock('../../../providers/session-bootstrap-provider', () => ({
  useSessionBootstrap: () => ({ state: mockSessionState }),
}));
jest.mock('../../../lib/api/invoices', () => ({
  loadInvoices: jest.fn(),
  loadInvoiceDetail: jest.fn(),
}));

const loadInvoicesMock = jest.mocked(loadInvoices);
const loadDetailMock = jest.mocked(loadInvoiceDetail);
const invoiceId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';
const organizationId = '33333333-3333-4333-8333-333333333333';
const bootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: userId, email: 'alex@example.com' },
  organization: {
    id: organizationId,
    name: 'Harbor Housing',
    vertical: 'homeless_shelter',
  },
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
  serverTime: '2026-08-01T12:00:00.000Z',
} as const satisfies MobileBootstrap;
const summary = {
  id: invoiceId,
  vendorName: 'Sysco',
  invoiceDate: '2026-07-30',
  totalAmount: 42.5,
  kind: 'invoice',
  ocrStatus: 'complete',
  reviewStatus: 'pending',
  paid: false,
  lineCount: 1,
  createdAt: '2026-07-30T14:58:00.000Z',
} as const;
const page: MobileInvoicesPage = { items: [summary], truncated: false };
const detail: MobileInvoiceDetail = {
  invoice: summary,
  lines: [
    {
      description: 'Soap',
      quantity: 2,
      unitPrice: 5,
      amount: 10,
      matched: false,
      canonicalItemId: null,
    },
  ],
  omittedLineCount: 0,
  extractedAt: '2026-07-30T15:00:00.000Z',
};
const clients = new Set<QueryClient>();

beforeEach(() => {
  mockParams = {};
  mockCanGoBack = true;
  mockSessionState = { status: 'ready', bootstrap };
  mockBack.mockReset();
  mockPush.mockReset();
  mockReplace.mockReset();
  loadInvoicesMock.mockReset().mockResolvedValue(page);
  loadDetailMock.mockReset().mockResolvedValue(detail);
});

afterEach(() => {
  for (const client of clients) client.clear();
  clients.clear();
});

it('opens the exact native detail and no longer offers a deleted web page', async () => {
  await renderRoute(<InvoicesRoute />);
  expect(await screen.findByText('Sysco')).toBeTruthy();

  await fireEvent.press(screen.getByRole('button', { name: /Sysco/ }));
  expect(mockPush).toHaveBeenCalledWith({ pathname: `/invoices/${invoiceId}` });

  // The web invoice pages were deleted; invoices are native-only now.
  expect(screen.queryByRole('button', { name: 'Upload invoice on web' })).toBeNull();
});

it('returns detail to the retained list stack and safely falls back to Invoices', async () => {
  mockParams = { invoiceId };
  const retained = await renderRoute(<InvoiceDetailRoute />);
  expect(await screen.findByText('Sysco')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Back' }));
  expect(mockBack).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('button', { name: 'Continue invoice work on web' })).toBeNull();
  await retained.unmount();

  mockCanGoBack = false;
  await renderRoute(<InvoiceDetailRoute />);
  expect(await screen.findByText('Sysco')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Back' }));
  expect(mockReplace).toHaveBeenCalledWith('/invoices');
});

it('keeps the web continuation absent for an offline cached workspace', async () => {
  mockSessionState = { status: 'offline_cached', bootstrap };
  await renderRoute(<InvoicesRoute />);
  expect(await screen.findByText('Sysco')).toBeTruthy();
  expect(screen.queryByRole('button', { name: /web/i })).toBeNull();
});

function renderRoute(element: React.ReactElement) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  return render(element, { wrapper: Wrapper });
}
