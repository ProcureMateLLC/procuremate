import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileInvoiceDetail,
  type MobileLocationsResponse,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import { createRoomItems, loadInventory } from '../../../lib/api/inventory';
import { approveInvoice, loadInvoiceDetail, rejectInvoice } from '../../../lib/api/invoices';
import { loadLocations } from '../../../lib/api/locations';
import { moveInventoryItem } from '../../../test/tracking-fixtures';
import { InvoiceDetailScreen } from '../invoice-detail-screen';

jest.mock('../../../lib/api/invoices', () => ({
  loadInvoices: jest.fn(),
  loadInvoiceDetail: jest.fn(),
  approveInvoice: jest.fn(),
  rejectInvoice: jest.fn(),
}));
jest.mock('../../../lib/api/inventory', () => ({
  loadInventory: jest.fn(),
  createRoomItems: jest.fn(),
}));
jest.mock('../../../lib/api/locations', () => ({ loadLocations: jest.fn() }));

const loadDetailMock = jest.mocked(loadInvoiceDetail);
const approveMock = jest.mocked(approveInvoice);
const rejectMock = jest.mocked(rejectInvoice);
const loadInventoryMock = jest.mocked(loadInventory);
const createRoomItemsMock = jest.mocked(createRoomItems);
const loadLocationsMock = jest.mocked(loadLocations);

const invoiceId = '11111111-1111-4111-8111-111111111111';
const canonicalId = '22222222-2222-4222-8222-222222222222';
const glovesCanonicalId = '55555555-5555-4555-8555-555555555555';
const searchItemId = '44444444-4444-4444-8444-444444444444';
const createdItemId = '99999999-9999-4999-8999-999999999999';
const roomId = '66666666-6666-4666-8666-666666666666';
const buildingId = '77777777-7777-4777-8777-777777777777';

const bootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: { id: 'org-1', name: 'Harbor', vertical: 'homeless_shelter' },
  role: 'staff',
  onboarding: { state: 'ready', organizationId: 'org-1' },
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

const managerBootstrap = {
  ...bootstrap,
  role: 'manager',
  capabilities: { ...bootstrap.capabilities, invoice_approval: true },
} as const satisfies MobileBootstrap;

const detail: MobileInvoiceDetail = {
  invoice: {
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
  },
  lines: [
    {
      description: 'Nitrile gloves',
      quantity: 2,
      unitPrice: 5,
      amount: 10,
      matched: false,
      canonicalItemId: null,
    },
  ],
  omittedLineCount: 1,
  extractedAt: '2026-07-30T15:00:00.000Z',
};

/** One line the matcher resolved, one it could not — the state the screen exists for. */
const mixedDetail: MobileInvoiceDetail = {
  ...detail,
  invoice: { ...detail.invoice, lineCount: 2 },
  lines: [
    {
      description: 'Nitrile gloves',
      quantity: 2,
      unitPrice: 5,
      amount: 10,
      matched: true,
      canonicalItemId: canonicalId,
    },
    {
      description: 'Mystery box',
      quantity: 1,
      unitPrice: null,
      amount: null,
      matched: false,
      canonicalItemId: null,
    },
  ],
  omittedLineCount: 0,
};

/** Both lines resolved, so Apply is offered without any matching first. */
const bothMatchedDetail: MobileInvoiceDetail = {
  ...mixedDetail,
  lines: [
    { ...mixedDetail.lines[0]!, matched: true, canonicalItemId: glovesCanonicalId },
    { ...mixedDetail.lines[1]!, matched: true, canonicalItemId: canonicalId },
  ],
};

const searchResult = {
  ...moveInventoryItem,
  id: searchItemId,
  displayName: 'Mystery box (12ct)',
};

const locations: MobileLocationsResponse = {
  buildings: [
    {
      id: buildingId,
      name: 'Main Building',
      address: null,
      inventoryCount: 1,
      criticalCount: 0,
      moveCount: 0,
      lowCount: 0,
      attentionCount: 0,
      rooms: [
        {
          id: roomId,
          name: 'Supply',
          buildingId,
          reservedKind: null,
          canCapture: true,
          cameraLive: false,
          inventoryCount: 1,
          criticalCount: 0,
          moveCount: 0,
          lowCount: 0,
          attentionCount: 0,
        },
      ],
    },
  ],
};

const clients = new Set<QueryClient>();

beforeEach(() => {
  loadDetailMock.mockReset();
  approveMock.mockReset();
  rejectMock.mockReset();
  loadInventoryMock.mockReset();
  createRoomItemsMock.mockReset();
  loadLocationsMock.mockReset();
});
afterEach(() => {
  for (const client of clients) client.clear();
  clients.clear();
});

it('shows exact invoice and line facts with a native next step and no fake approval', async () => {
  loadDetailMock.mockResolvedValue(detail);
  await renderDetail();

  expect(await screen.findByText('Sysco')).toBeTruthy();
  expect(screen.getByText('42.50')).toBeTruthy();
  expect(screen.getByText('Nitrile gloves')).toBeTruthy();
  expect(screen.getByText('2 × 5.00')).toBeTruthy();
  expect(screen.getByText('1 line could not be read')).toBeTruthy();
  expect(
    screen.getByText(
      'Match each line to a product below, then apply the invoice to stock its lines.',
    ),
  ).toBeTruthy();
  expect(screen.queryByRole('button', { name: /approve|apply stock/i })).toBeNull();
  // The web invoice pages are deleted; nothing here may point at them.
  expect(screen.queryByRole('button', { name: /web/i })).toBeNull();
});

it('fails closed for invalid ids…', async () => {
  const invalid = await renderDetail({ invoiceId: 'not-a-uuid' });
  expect(await screen.findByText('Invalid invoice link')).toBeTruthy();
  expect(loadDetailMock).not.toHaveBeenCalled();
  await invalid.unmount();
});

it('shows match state per line and gates Apply on it', async () => {
  loadDetailMock.mockResolvedValue(mixedDetail);
  await renderDetail({ bootstrap: managerBootstrap });

  expect(await screen.findByText('Matched')).toBeTruthy();
  expect(screen.getByText('Needs a product')).toBeTruthy();
  expect(screen.getByText('1 line still needs a product')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Apply to stock' })).toBeDisabled();
  expect(screen.getByRole('button', { name: 'Close without applying' })).toBeEnabled();
});

it('points an unmatched line at an existing product and applies', async () => {
  loadDetailMock.mockResolvedValue(mixedDetail);
  loadInventoryMock.mockResolvedValue({ items: [searchResult], nextCursor: null, total: 1 });
  approveMock.mockResolvedValue({ approved: true, linesStocked: 1, unmatched: [] });
  await renderDetail({ bootstrap: managerBootstrap, onApprove: approveMock });

  await fireEvent.press(await screen.findByRole('button', { name: 'Find product' }));
  await fireEvent.changeText(await screen.findByLabelText('Search products'), 'box');
  await fireEvent.press(await screen.findByRole('button', { name: /^Mystery box \(12ct\) · / }));

  expect(await screen.findByText(/^Mystery box \(12ct\) · /)).toBeTruthy();
  expect(screen.queryByText('Needs a product')).toBeNull();

  const apply = screen.getByRole('button', { name: 'Apply to stock' });
  expect(apply).toBeEnabled();
  await act(async () => {
    await fireEvent.press(apply);
  });

  await waitFor(() =>
    expect(approveMock).toHaveBeenCalledWith({
      invoiceId,
      lines: [
        {
          mode: 'new',
          display_name: 'Nitrile gloves',
          canonical_item_id: canonicalId,
          quantity: 2,
          unit_price: 5,
        },
        { mode: 'existing', inventory_item_id: searchItemId, quantity: 1, unit_price: null },
      ],
      requestKey: expect.stringMatching(/^invoice-approve-/) as unknown as string,
    }),
  );
  expect(await screen.findByText('Invoice applied')).toBeTruthy();
  expect(screen.getByText('1 line added to stock')).toBeTruthy();
});

it('adds an unmatched line as a new product in a chosen room, then applies it as existing', async () => {
  loadDetailMock.mockResolvedValue(mixedDetail);
  loadLocationsMock.mockResolvedValue(locations);
  createRoomItemsMock.mockResolvedValue({ lines_applied: 1, item_ids: [createdItemId] });
  approveMock.mockResolvedValue({ approved: true, linesStocked: 2, unmatched: [] });
  await renderDetail({ bootstrap: managerBootstrap, onApprove: approveMock });

  await fireEvent.press(await screen.findByRole('button', { name: 'Add as new product' }));
  await act(async () => {
    await fireEvent.press(await screen.findByRole('button', { name: 'Supply' }));
  });

  // Zero, not the invoiced 1: the create only names the product in the room.
  // The approve below stocks the invoiced quantity once — sending it here too
  // would count the delivery twice.
  await waitFor(() =>
    expect(createRoomItemsMock).toHaveBeenCalledWith({
      roomId,
      lines: [{ display_name: 'Mystery box', quantity: 0 }],
      requestKey: expect.stringMatching(/^invoice-line-/) as unknown as string,
    }),
  );
  await waitFor(() => expect(screen.queryByText('Needs a product')).toBeNull());

  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Apply to stock' }));
  });

  await waitFor(() =>
    expect(approveMock).toHaveBeenCalledWith(
      expect.objectContaining({
        lines: [
          expect.objectContaining({ mode: 'new', display_name: 'Nitrile gloves' }),
          { mode: 'existing', inventory_item_id: createdItemId, quantity: 1, unit_price: null },
        ],
      }),
    ),
  );
});

it('holds the approve key across a failed attempt and rotates it after a completed receipt', async () => {
  loadDetailMock.mockResolvedValue(bothMatchedDetail);
  loadInventoryMock.mockResolvedValue({ items: [searchResult], nextCursor: null, total: 1 });
  approveMock
    .mockRejectedValueOnce(new Error('transport'))
    .mockResolvedValueOnce({ approved: false, linesStocked: 0, unmatched: ['Nitrile gloves'] })
    .mockResolvedValue({ approved: true, linesStocked: 2, unmatched: [] });
  await renderDetail({ bootstrap: managerBootstrap, onApprove: approveMock });

  await act(async () => {
    await fireEvent.press(await screen.findByRole('button', { name: 'Apply to stock' }));
  });
  expect(await screen.findByText('Could not apply this invoice. Try again.')).toBeTruthy();

  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Apply to stock' }));
  });
  await waitFor(() => expect(approveMock).toHaveBeenCalledTimes(2));
  const firstKey = approveMock.mock.calls[0]?.[0].requestKey;
  expect(approveMock.mock.calls[1]?.[0].requestKey).toBe(firstKey);

  expect(
    await screen.findByText(
      'Nitrile gloves no longer matches a product. Point it at one and try again.',
    ),
  ).toBeTruthy();
  expect(screen.getByText('Needs a product')).toBeTruthy();

  await fireEvent.press(screen.getByRole('button', { name: 'Find product' }));
  await fireEvent.changeText(await screen.findByLabelText('Search products'), 'box');
  await fireEvent.press(await screen.findByRole('button', { name: /^Mystery box \(12ct\) · / }));
  await waitFor(() => expect(screen.getByRole('button', { name: 'Apply to stock' })).toBeEnabled());
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Apply to stock' }));
  });

  await waitFor(() => expect(approveMock).toHaveBeenCalledTimes(3));
  expect(approveMock.mock.calls[2]?.[0].requestKey).not.toBe(firstKey);
});

// The seam reports "stock landed, status flip failed" as approved:false with
// nothing unmatched. Calling that "applied" would leave a pending invoice one
// tap from being stocked a second time.
it('does not call a stocked-but-unclosed invoice applied, and withdraws Apply', async () => {
  loadDetailMock.mockResolvedValue(bothMatchedDetail);
  approveMock.mockResolvedValue({ approved: false, linesStocked: 2, unmatched: [] });
  await renderDetail({ bootstrap: managerBootstrap, onApprove: approveMock });

  await act(async () => {
    await fireEvent.press(await screen.findByRole('button', { name: 'Apply to stock' }));
  });

  expect(
    await screen.findByText(
      'The stock was added, but this invoice could not be closed. Check it in Invoices before applying again.',
    ),
  ).toBeTruthy();
  expect(screen.queryByText('Invoice applied')).toBeNull();
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Apply to stock' })).toBeNull());
  expect(screen.queryByRole('button', { name: 'Close without applying' })).toBeNull();
});

it('shows what the server said when the approve conflicts, and refetches the invoice', async () => {
  loadDetailMock.mockResolvedValue(bothMatchedDetail);
  approveMock.mockRejectedValue({
    kind: 'conflict',
    status: 409,
    message: 'This invoice was already decided',
  });
  await renderDetail({ bootstrap: managerBootstrap, onApprove: approveMock });
  await waitFor(() => expect(loadDetailMock).toHaveBeenCalledTimes(1));

  await act(async () => {
    await fireEvent.press(await screen.findByRole('button', { name: 'Apply to stock' }));
  });

  expect(await screen.findByText('This invoice was already decided')).toBeTruthy();
  expect(screen.queryByText('Could not apply this invoice. Try again.')).toBeNull();
  await waitFor(() => expect(loadDetailMock.mock.calls.length).toBeGreaterThan(1));
});

// The invoice add flow borrows the scan screen's room picker; its copy must not
// talk about captures here.
it('says the product cannot be added when rooms fail to load', async () => {
  loadDetailMock.mockResolvedValue(mixedDetail);
  loadLocationsMock.mockRejectedValue({ kind: 'server', status: 503, message: 'no rooms' });
  await renderDetail({ bootstrap: managerBootstrap });

  await fireEvent.press(await screen.findByRole('button', { name: 'Add as new product' }));
  expect(
    await screen.findByText('Rooms could not be loaded, so the product cannot be added yet.'),
  ).toBeTruthy();
});

it('closes without applying through the reject seam', async () => {
  loadDetailMock.mockResolvedValueOnce(mixedDetail).mockResolvedValue({
    ...mixedDetail,
    invoice: { ...mixedDetail.invoice, reviewStatus: 'rejected' },
  });
  rejectMock.mockResolvedValue({ id: invoiceId, reviewStatus: 'rejected' });
  await renderDetail({ bootstrap: managerBootstrap, onReject: rejectMock });

  await fireEvent.press(await screen.findByRole('button', { name: 'Close without applying' }));
  await act(async () => {
    await fireEvent.press(await screen.findByRole('button', { name: 'Close invoice' }));
  });

  await waitFor(() => expect(rejectMock).toHaveBeenCalledWith({ invoiceId }));
  expect((await screen.findAllByText('Not applied')).length).toBeGreaterThan(0);
});

it.each([
  ['staff', bootstrap],
  [
    'a manager without invoice filing',
    { ...managerBootstrap, capabilities: bootstrap.capabilities },
  ],
])('offers no decisions to %s', async (_label, who) => {
  loadDetailMock.mockResolvedValue(mixedDetail);
  await renderDetail({ bootstrap: who });

  expect(await screen.findByText('Matched')).toBeTruthy();
  expect(screen.getByText('Needs a product')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'Apply to stock' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Find product' })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Close without applying' })).toBeNull();
});

async function renderDetail({
  bootstrap: who = bootstrap,
  invoiceId: selectedId = invoiceId,
  onApprove,
  onReject,
}: {
  bootstrap?: MobileBootstrap;
  invoiceId?: string;
  onApprove?: typeof approveInvoice;
  onReject?: typeof rejectInvoice;
} = {}) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  if (who.organization === null) throw new Error('test bootstrap must be in an organization');
  const view = await render(
    <InvoiceDetailScreen
      bootstrap={who}
      invoiceId={selectedId}
      onApprove={onApprove}
      onBack={jest.fn()}
      onReject={onReject}
    />,
    { wrapper: Wrapper },
  );
  return view;
}
