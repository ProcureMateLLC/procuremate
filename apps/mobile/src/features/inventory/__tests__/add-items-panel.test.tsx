import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { loadInventory } from '../../../lib/api/inventory';
import type { ReadyMobileBootstrap } from '../../../lib/query/query-key';
import { inventoryPage } from '../../../test/tracking-fixtures';
import { AddItemsPanel } from '../add-items-panel';
import { MOBILE_API_VERSION } from '@procuremate/shared-types';

const mockPush = jest.fn();
jest.mock('expo-router', () => ({ useRouter: () => ({ push: mockPush }) }));
jest.mock('../../../lib/api/inventory', () => ({ loadInventory: jest.fn() }));
jest.mock('../../../components/ui/product-image', () => ({ ProductImage: () => null }));
const bootstrap: ReadyMobileBootstrap = {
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
  serverTime: '2026-08-01T12:00:00.000Z',
};

afterEach(cleanup);

it('uses a catalog name but requires a fresh quantity and retains its key after a lost response', async () => {
  jest.mocked(loadInventory).mockResolvedValue(inventoryPage);
  const submit = jest
    .fn()
    .mockRejectedValueOnce(new Error('response lost'))
    .mockResolvedValue(undefined);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = await render(
    <QueryClientProvider client={queryClient}>
      <AddItemsPanel bootstrap={bootstrap} roomName="Pantry" submit={submit} />
    </QueryClientProvider>,
  );
  await fireEvent.press(screen.getByRole('button', { name: 'Add items to this room' }));
  await fireEvent.press(await screen.findByRole('button', { name: 'Add Gloves' }));
  expect(screen.getByLabelText('Item 1 name').props.value).toBe('Gloves');
  expect(screen.getByLabelText('Item 1 quantity').props.value).toBe('');
  expect(screen.getByText('How many are you adding?')).toBeTruthy();
  expect(screen.getByText(/This adds to any stock already in the room/)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Save 1 item' })).toBeDisabled();
  await fireEvent.changeText(screen.getByLabelText('Item 1 quantity'), '7');
  await fireEvent.press(screen.getByRole('button', { name: 'Save 1 item' }));
  await screen.findByText('Could not save those items. Try again.');
  await fireEvent.press(screen.getByRole('button', { name: 'Save 1 item' }));
  await waitFor(() => expect(screen.queryByLabelText('Item 1 quantity')).toBeNull());
  expect(submit.mock.calls[0]?.[0]).toEqual([{ display_name: 'Gloves', quantity: 7 }]);
  expect(submit.mock.calls[1]).toEqual(submit.mock.calls[0]);
  await fireEvent.press(screen.getByRole('button', { name: 'Add items to this room' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Scan something new' }));
  expect(mockPush).toHaveBeenCalledWith('/scan');
  await view.unmount();
  queryClient.clear();
});
