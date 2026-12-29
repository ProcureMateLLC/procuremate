import {
  MOBILE_API_VERSION,
  type MobileBootstrap,
  type MobileReviewAddOffer,
  type MobileReviewExtras,
  type MobileReviewItem,
} from '@procuremate/shared-types';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import type { PropsWithChildren } from 'react';

import { loadInventory, setItemUnit } from '../../../lib/api/inventory';
import {
  addReviewToRoom,
  decideReview,
  loadReviewExtras,
  loadReviewPage,
} from '../../../lib/api/review';
import { ids, inventoryPage, webcamReviewItem } from '../../../test/tracking-fixtures';
import { ReviewScreen } from '../review-screen';

jest.mock('../../../lib/api/review', () => ({
  addReviewToRoom: jest.fn(),
  decideReview: jest.fn(),
  loadReviewExtras: jest.fn(),
  loadReviewItem: jest.fn(),
  loadReviewPage: jest.fn(),
}));
jest.mock('../../../lib/api/inventory', () => ({
  loadInventory: jest.fn(),
  setItemUnit: jest.fn(),
}));

const loadReviewPageMock = jest.mocked(loadReviewPage);
const loadReviewExtrasMock = jest.mocked(loadReviewExtras);
const addReviewToRoomMock = jest.mocked(addReviewToRoom);
const decideReviewMock = jest.mocked(decideReview);
const setItemUnitMock = jest.mocked(setItemUnit);
const loadInventoryMock = jest.mocked(loadInventory);
const testQueryClients = new Set<QueryClient>();

const bootstrap = {
  apiVersion: MOBILE_API_VERSION,
  user: { id: 'user-1', email: 'alex@example.com' },
  organization: { id: 'org-1', name: 'Maple Park', vertical: 'nursing_home' },
  role: 'staff',
  onboarding: { state: 'ready', organizationId: 'org-1' },
  capabilities: {
    review_decision: true,
    atomic_scan_commit: false,
    atomic_receiving: false,
    push_ios: false,
    request_actions: false,
    internal_transfer: false,
    web_handoff: false,
    invoice_approval: false,
    onboarding_capture: false,
    item_edit: true,
  },
  unreadNotifications: 0,
  serverTime: '2026-10-12T12:00:00.000Z',
} as const satisfies MobileBootstrap;

const scope = ['mobile', 'product', 'user-1', 'org-1'] as const;
const EXISTING_ID = '88888888-8888-4888-8888-888888888888';

/** A camera reading of a product the room's list does not have: two bottles put on the shelf. */
const newProduct: MobileReviewItem = {
  id: ids.inference,
  source: 'inference_result',
  capturedAt: '2026-10-12T11:59:00.000Z',
  cameraLabel: 'Supply camera',
  roomId: ids.room,
  roomName: 'Supply',
  imageUrl: null,
  question: 'This camera reading is waiting for a person to confirm what was taken or added.',
  issues: [],
  changes: [
    {
      changeIndex: 0,
      kind: 'delta',
      inventoryItemId: null,
      suggestedItemId: null,
      itemName: 'Listerine Cool Mint',
      quantity: 2,
      direction: 'add',
      confidence: 0,
      ambiguous: false,
      willApply: false,
      needsItemChoice: true,
    },
  ],
};

const oneTap: MobileReviewAddOffer = {
  name: 'Listerine Cool Mint',
  packageType: 'bottle',
  unitOne: 'bottle',
  unitMany: 'bottles',
  primary: true,
  ask: 'confirm_added',
  shelfCount: 2,
};

function extrasWith(overrides: Partial<MobileReviewExtras> = {}): MobileReviewExtras {
  return {
    question: 'Listerine Cool Mint isn’t on Supply’s list.',
    add: oneTap,
    unitSwitch: null,
    ...overrides,
  };
}

const added = {
  outcome: 'added' as const,
  inventoryItemId: ids.item,
  displayName: 'Listerine Cool Mint',
  quantityOnHand: 2,
  replayed: false,
};

beforeEach(() => {
  loadReviewPageMock
    .mockReset()
    .mockResolvedValue({ items: [newProduct], nextCursor: null, total: 1 });
  loadReviewExtrasMock.mockReset().mockResolvedValue(extrasWith());
  addReviewToRoomMock.mockReset().mockResolvedValue(added);
  decideReviewMock.mockReset();
  setItemUnitMock.mockReset().mockResolvedValue({ id: ids.item, unit: 'bottle' });
  loadInventoryMock.mockReset().mockResolvedValue(inventoryPage);
});

afterEach(() => {
  for (const queryClient of testQueryClients) queryClient.clear();
  testQueryClients.clear();
});

it('adds what the camera saw go on the shelf in one tap, and the card leaves', async () => {
  const { queryClient } = await renderScreen();
  await openFirstReview();
  const invalidate = jest.spyOn(queryClient, 'invalidateQueries');

  expect(await screen.findByText('Listerine Cool Mint isn’t on Supply’s list.')).toBeTruthy();
  expect(
    screen.getByText(
      'The camera saw 2 bottles go on the shelf, so its count starts at 2. If some were already there, change it.',
    ),
  ).toBeTruthy();
  expect(screen.queryByLabelText('How many are on the shelf now?')).toBeNull();
  await act(async () => {
    await fireEvent.press(
      screen.getByRole('button', { name: 'Add 2 × Listerine Cool Mint to Supply' }),
    );
  });

  expect(loadReviewExtrasMock).toHaveBeenCalledWith(ids.inference, {
    signal: expect.any(AbortSignal),
  });
  expect(addReviewToRoomMock).toHaveBeenCalledWith({
    id: ids.inference,
    input: { display_name: 'Listerine Cool Mint', quantity_on_shelf: 2, count_from_camera: true },
  });
  expect(
    await screen.findByText('Added to Supply. 2 bottles of Listerine Cool Mint on the shelf now.'),
  ).toBeTruthy();
  expect(await screen.findByText("You're all caught up")).toBeTruthy();
  expect(decideReviewMock).not.toHaveBeenCalled();
  // The new room row reaches every inventory surface, and the queue refreshes.
  for (const family of ['locations', 'inventory', 'review', 'review-extras', 'today']) {
    expect(invalidate).toHaveBeenCalledWith({ queryKey: [...scope, family] });
  }
});

it('lets the person change the camera’s count or name before adding', async () => {
  await renderScreen();
  await openFirstReview();

  await fireEvent.press(await screen.findByRole('button', { name: 'Change count or name' }));
  await fireEvent.changeText(screen.getByLabelText('How many are on the shelf now?'), '5');
  await fireEvent.changeText(screen.getByLabelText('Name'), 'Cool Mint Mouthwash');
  await act(async () => {
    await fireEvent.press(
      screen.getByRole('button', { name: 'Add 5 × Cool Mint Mouthwash to Supply' }),
    );
  });

  // A count the person typed is theirs: the server is not asked to vouch for it.
  expect(addReviewToRoomMock).toHaveBeenCalledWith({
    id: ids.inference,
    input: { display_name: 'Cool Mint Mouthwash', quantity_on_shelf: 5 },
  });
});

it('asks only how many are left after a take', async () => {
  loadReviewExtrasMock.mockResolvedValue(
    extrasWith({ add: { ...oneTap, ask: 'count_left', shelfCount: null } }),
  );

  await renderScreen();
  await openFirstReview();

  const add = await screen.findByRole('button', { name: 'Add Listerine Cool Mint to Supply' });
  expect(add.props.accessibilityState).toMatchObject({ disabled: true });
  expect(screen.queryByLabelText('Name')).toBeNull();
  expect(screen.getByRole('button', { name: 'Change name' })).toBeTruthy();
  await fireEvent.changeText(screen.getByLabelText('How many are left?'), '3');
  await act(async () => {
    await fireEvent.press(
      screen.getByRole('button', { name: 'Add Listerine Cool Mint to Supply' }),
    );
  });

  expect(addReviewToRoomMock).toHaveBeenCalledWith({
    id: ids.inference,
    input: { display_name: 'Listerine Cool Mint', quantity_on_shelf: 3 },
  });
});

it('switches to the shelf count at once when the server will not take the camera’s count', async () => {
  const countNeeded =
    'Another camera reading in Supply may be more of this product. Count what is on the shelf now and add that number.';
  addReviewToRoomMock.mockRejectedValueOnce({
    kind: 'conflict',
    status: 409,
    message: countNeeded,
    code: 'count_needed',
  });

  await renderScreen();
  await openFirstReview();
  await act(async () => {
    await fireEvent.press(
      await screen.findByRole('button', { name: 'Add 2 × Listerine Cool Mint to Supply' }),
    );
  });

  expect(await screen.findByText(countNeeded)).toBeTruthy();
  const shelf = screen.getByLabelText('How many are on the shelf now?');
  expect(shelf.props.value).toBe('');
  expect(screen.getByLabelText('Name').props.value).toBe('Listerine Cool Mint');
  await fireEvent.changeText(shelf, '3');
  await act(async () => {
    await fireEvent.press(
      screen.getByRole('button', { name: 'Add Listerine Cool Mint to Supply' }),
    );
  });

  expect(addReviewToRoomMock).toHaveBeenLastCalledWith({
    id: ids.inference,
    input: { display_name: 'Listerine Cool Mint', quantity_on_shelf: 3 },
  });
});

it('leads to the row already on the list instead of adding a second one', async () => {
  addReviewToRoomMock.mockResolvedValue({
    outcome: 'already_on_list',
    inventoryItemId: EXISTING_ID,
    displayName: 'Listerine Rinse',
    addedAfterReading: false,
    message: 'Listerine Rinse is already on Supply’s list. Pick it in the list below.',
  });
  decideReviewMock.mockResolvedValue({ status: 'approved' });

  await renderScreen();
  await openFirstReview();
  await act(async () => {
    await fireEvent.press(
      await screen.findByRole('button', { name: 'Add 2 × Listerine Cool Mint to Supply' }),
    );
  });

  expect(
    await screen.findByText(
      'Listerine Rinse is already on Supply’s list. Pick it in the list below.',
    ),
  ).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Add .* to Supply$/ })).toBeNull();
  // The older row is the product the camera missed: confirming it is what is left.
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Confirm' }));
  });
  expect(decideReviewMock).toHaveBeenCalledWith({
    source: 'inference_result',
    id: ids.inference,
    decision: {
      action: 'approve_items',
      items: [{ source_index: null, inventory_item_id: EXISTING_ID, quantity: 2 }],
    },
  });
});

it('keeps the add behind its own button when it is a second choice', async () => {
  loadReviewExtrasMock.mockResolvedValue(
    extrasWith({
      question: null,
      add: { ...oneTap, primary: false, ask: 'count_on_shelf', shelfCount: null },
    }),
  );

  await renderScreen();
  await openFirstReview();

  expect(await screen.findByText(newProduct.question!)).toBeTruthy();
  expect(screen.queryByLabelText('How many are on the shelf now?')).toBeNull();
  await fireEvent.press(
    await screen.findByRole('button', { name: 'Not tracked yet? Add it to Supply' }),
  );
  expect(screen.getByLabelText('Name')).toBeTruthy();
  expect(screen.getByLabelText('How many are on the shelf now?')).toBeTruthy();
});

it('offers today’s card unchanged where the server has no extras (an older server)', async () => {
  loadReviewExtrasMock.mockRejectedValue({ kind: 'not_found', status: 404, message: 'Not found' });

  await renderScreen();
  await openFirstReview();

  expect(await screen.findByText(newProduct.question!)).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Name the item' })).toBeTruthy();
  await waitFor(() => expect(loadReviewExtrasMock).toHaveBeenCalled());
  expect(screen.queryByRole('button', { name: /Add|Not tracked yet/ })).toBeNull();
});

it('asks nothing more without the review decision capability', async () => {
  await renderScreen({
    ...bootstrap,
    capabilities: { ...bootstrap.capabilities, review_decision: false },
  });
  await openFirstReview();

  expect(await screen.findByText('Deciding happens on the web for now.')).toBeTruthy();
  expect(loadReviewExtrasMock).not.toHaveBeenCalled();
});

it('asks nothing more of a webcam capture, which has no extras', async () => {
  loadReviewPageMock.mockResolvedValue({ items: [webcamReviewItem], nextCursor: null, total: 1 });

  await renderScreen();
  await openFirstReview();

  expect(await screen.findByRole('button', { name: 'Confirm' })).toBeTruthy();
  expect(loadReviewExtrasMock).not.toHaveBeenCalled();
});

it('counts an item one at a time in the camera’s package once the person says so', async () => {
  loadReviewExtrasMock.mockResolvedValue({
    question: null,
    add: null,
    unitSwitch: {
      kind: 'count_in_package',
      itemId: ids.item,
      itemName: 'Soap',
      packageType: 'bottle',
      packageOne: 'bottle',
      packageMany: 'bottles',
      quantityOnHand: 50,
    },
  });
  decideReviewMock.mockResolvedValue({ status: 'approved' });

  const { queryClient } = await renderScreen();
  await openFirstReview();
  const invalidate = jest.spyOn(queryClient, 'invalidateQueries');

  expect(
    await screen.findByText(
      'The camera thinks this is Soap and counted bottles. Is one Soap one bottle? Your 50 on hand would read 50 bottles.',
    ),
  ).toBeTruthy();
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Yes, count in bottles' }));
  });

  expect(setItemUnitMock).toHaveBeenCalledWith({ itemId: ids.item, unit: 'bottle' });
  expect(await screen.findByText('Soap is now counted in bottles. No count changed.')).toBeTruthy();
  expect(invalidate).toHaveBeenCalledWith({ queryKey: [...scope, 'review-extras'] });
  // Soap is picked, so confirming the camera's count is the next step.
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Confirm' }));
  });
  expect(decideReviewMock).toHaveBeenCalledWith({
    source: 'inference_result',
    id: ids.inference,
    decision: {
      action: 'approve_items',
      items: [{ source_index: null, inventory_item_id: ids.item, quantity: 2 }],
    },
  });
});

it('opens the item instead, closing the card first', async () => {
  loadReviewExtrasMock.mockResolvedValue({
    question: null,
    add: null,
    unitSwitch: {
      kind: 'count_in_package',
      itemId: ids.item,
      itemName: 'Soap',
      packageType: 'bottle',
      packageOne: 'bottle',
      packageMany: 'bottles',
      quantityOnHand: null,
    },
  });
  const onOpenItem = jest.fn();

  await renderScreen(bootstrap, onOpenItem);
  await openFirstReview();
  await fireEvent.press(await screen.findByRole('button', { name: 'No, open Soap' }));

  expect(onOpenItem).toHaveBeenCalledWith(ids.item);
  expect(setItemUnitMock).not.toHaveBeenCalled();
  await waitFor(() => expect(screen.queryByRole('header', { name: 'Review a change' })).toBeNull());
});

it('says which unit to answer in for an item counted in cases, and offers no switch', async () => {
  loadReviewExtrasMock.mockResolvedValue({
    question: null,
    add: null,
    unitSwitch: {
      kind: 'counted_in_other_unit',
      itemId: ids.item,
      itemName: 'Soap',
      packageMany: 'bottles',
      unitMany: 'cases',
    },
  });

  await renderScreen();
  await openFirstReview();

  expect(
    await screen.findByText(
      'The camera thinks this is Soap. It counted bottles, but Soap is counted in cases. If it is Soap, enter the change in cases.',
    ),
  ).toBeTruthy();
  expect(screen.queryByRole('button', { name: /^Yes, count in/ })).toBeNull();
});

async function renderScreen(
  activeBootstrap: MobileBootstrap & { organization: object } = bootstrap,
  onOpenItem?: (itemId: string) => void,
) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  testQueryClients.add(queryClient);
  function Wrapper({ children }: PropsWithChildren) {
    return <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>;
  }
  const view = await render(
    <ReviewScreen bootstrap={activeBootstrap as never} onOpenItem={onOpenItem} />,
    { wrapper: Wrapper },
  );
  return { ...view, queryClient };
}

async function openFirstReview() {
  const rows = await screen.findAllByRole('button', { name: /^Review change:/ });
  await fireEvent.press(rows[rows.length - 1]!);
}
