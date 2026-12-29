import { MOBILE_API_VERSION, type MobileBootstrap } from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { loadSuppliers, saveSupplier, removeSupplier } from '../../../lib/api/suppliers';
import { SuppliersScreen } from '../suppliers-screen';
jest.mock('../../../lib/api/suppliers', () => ({
  loadSuppliers: jest.fn(),
  saveSupplier: jest.fn(),
  removeSupplier: jest.fn(),
}));
jest.mock('expo-crypto', () => ({ randomUUID: () => '11111111-1111-4111-8111-111111111111' }));
const bootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: { id: 'org-1', name: 'Harbor Housing', vertical: 'homeless_shelter' },
  role: 'manager',
  onboarding: { state: 'ready', organizationId: 'org-1' },
  capabilities: {
    review_decision: false,
    atomic_scan_commit: false,
    atomic_receiving: false,
    push_ios: false,
    request_actions: false,
    internal_transfer: false,
    web_handoff: false,
    invoice_approval: false,
    onboarding_capture: false,
    item_edit: false,
  },
  unreadNotifications: 0,
  serverTime: '2026-07-31T12:00:00.000Z',
} as const satisfies MobileBootstrap;

const clients: QueryClient[] = [];
beforeEach(() => {
  jest.clearAllMocks();
  jest.mocked(loadSuppliers).mockResolvedValue({ items: [], total: 0, offset: 0, limit: 30 });
});
afterEach(async () => {
  await cleanup();
  clients.forEach((client) => client.clear());
});
async function setup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  clients.push(client);
  await render(
    <QueryClientProvider client={client}>
      <SuppliersScreen bootstrap={bootstrap} online onBack={jest.fn()} />
    </QueryClientProvider>,
  );
  await screen.findByText('No suppliers yet');
}
it('blocks staff before a supplier query is started', async () => {
  await render(
    <SuppliersScreen bootstrap={{ ...bootstrap, role: 'staff' }} online onBack={jest.fn()} />,
  );
  expect(screen.getByText('Manager access required')).toBeTruthy();
  expect(loadSuppliers).not.toHaveBeenCalled();
});
it('validates and preserves the same creation key when retrying a failed save', async () => {
  jest
    .mocked(saveSupplier)
    .mockRejectedValueOnce(new Error('Offline'))
    .mockResolvedValueOnce({ id: '11111111-1111-4111-8111-111111111111' });
  await setup();
  await fireEvent.press(screen.getByRole('button', { name: 'Add supplier' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Save supplier' }));
  expect(saveSupplier).not.toHaveBeenCalled();
  await fireEvent.changeText(screen.getByLabelText('Name'), 'Supply Co');
  await fireEvent.press(screen.getByRole('button', { name: 'Save supplier' }));
  await screen.findByText('Offline');
  await fireEvent.press(screen.getByRole('button', { name: 'Save supplier' }));
  await waitFor(() => expect(saveSupplier).toHaveBeenCalledTimes(2));
  expect(jest.mocked(saveSupplier).mock.calls[0]).toEqual(jest.mocked(saveSupplier).mock.calls[1]);
  expect(removeSupplier).not.toHaveBeenCalled();
});

it('searches the full supplier list from its first page and paginates the same search', async () => {
  await setup();
  const supplier = {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'Glove supplier',
    website: null,
    contact_email: null,
    notes: null,
  };
  jest.mocked(loadSuppliers).mockImplementation((offset) =>
    Promise.resolve({
      items: [
        {
          ...supplier,
          id: offset === 0 ? supplier.id : '22222222-2222-4222-8222-222222222222',
          name: offset === 0 ? supplier.name : 'Glove supplier two',
        },
      ],
      total: 2,
      offset,
      limit: 1,
    }),
  );
  await fireEvent.changeText(screen.getByLabelText('Search suppliers'), 'Glove');
  await screen.findByText('Glove supplier');
  expect(loadSuppliers).toHaveBeenLastCalledWith(
    0,
    'Glove',
    expect.objectContaining({ signal: expect.anything() }),
  );
  await fireEvent.press(screen.getByRole('button', { name: 'More suppliers' }));
  await screen.findByText('Glove supplier two');
  expect(loadSuppliers).toHaveBeenLastCalledWith(
    1,
    'Glove',
    expect.objectContaining({ signal: expect.anything() }),
  );
  expect(screen.queryByRole('button', { name: 'More suppliers' })).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: /^Glove supplier\./ }));
  expect(screen.getByLabelText('Name')).toHaveDisplayValue('Glove supplier');
  expect(screen.queryByLabelText('Search suppliers')).toBeNull();
  expect(screen.queryByText('Glove supplier two')).toBeNull();
  await fireEvent.press(screen.getByRole('button', { name: 'Cancel' }));
  expect(screen.getByLabelText('Search suppliers')).toHaveDisplayValue('Glove');
  expect(screen.getByText('Glove supplier two')).toBeTruthy();
});
