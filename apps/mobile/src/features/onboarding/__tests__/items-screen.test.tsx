import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import { ItemsScreen } from '../items-screen';

jest.mock('expo-camera', () => ({ CameraView: 'CameraView' }));

const mockController = {
  added: null as unknown,
  addUnmatched: jest.fn(),
  analysis: null,
  barcode: null,
  captureFromCamera: jest.fn(),
  captureFromLibrary: jest.fn(),
  clearResult: jest.fn(),
  commitCount: jest.fn(),
  committed: null,
  discardCapture: jest.fn(),
  error: null,
  mode: 'camera' as const,
  permission: { status: 'granted', canAskAgain: true, canOpenSettings: false },
  records: [],
  requestAccess: jest.fn(),
  retryCapture: jest.fn(),
  reviewItems: [] as unknown[],
  scanBarcode: jest.fn(),
  setMode: jest.fn(),
  setQuantity: jest.fn(),
  status: 'idle' as const,
};
jest.mock('../../scan/use-scan-controller', () => ({
  useScanController: () => mockController,
}));

const scope = { userId: 'user-1', organizationId: 'org-1' };

const oneRoom = {
  buildings: [
    {
      id: 'building-1',
      name: 'Main building',
      address: null,
      inventoryCount: 0,
      criticalCount: 0,
      moveCount: 0,
      lowCount: 0,
      attentionCount: 0,
      rooms: [
        {
          id: 'room-1',
          name: 'Pantry',
          buildingId: 'building-1',
          reservedKind: null,
          canCapture: true,
          cameraLive: false,
          inventoryCount: 0,
          criticalCount: 0,
          moveCount: 0,
          lowCount: 0,
          attentionCount: 0,
        },
      ],
    },
  ],
};

async function typeOneItem(name: string, quantity: string) {
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Type your items instead' }));
  });
  await fireEvent.changeText(screen.getByLabelText('Item 1 name'), name);
  await fireEvent.changeText(screen.getByLabelText('Item 1 quantity'), quantity);
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save 1 item' }));
  });
}

beforeEach(() => {
  jest.clearAllMocks();
  mockController.reviewItems = [];
  mockController.status = 'idle';
});

it('types items straight into the room on screen through the create seam', async () => {
  const loadRooms = jest.fn().mockResolvedValue(oneRoom);
  const submitTypedItems = jest.fn().mockResolvedValue({ lines_applied: 1, item_ids: ['id-1'] });
  const submitTypedFallback = jest.fn();
  const onDone = jest.fn();

  await render(
    <ItemsScreen
      loadRooms={loadRooms}
      onDone={onDone}
      scope={scope}
      submitTypedFallback={submitTypedFallback}
      submitTypedItems={submitTypedItems}
    />,
  );
  await waitFor(() => expect(screen.getByText(/They're added straight to Pantry\./)).toBeTruthy());

  await typeOneItem('Canned soup', '12');

  expect(submitTypedItems).toHaveBeenCalledWith({
    roomId: 'room-1',
    lines: [{ display_name: 'Canned soup', quantity: 12 }],
    requestKey: expect.stringMatching(/^onboarding-items:/),
  });
  expect(submitTypedFallback).not.toHaveBeenCalled();
  // One item on the last (only) room finishes the step.
  expect(onDone).toHaveBeenCalledTimes(1);
});

// Rooms failing to load right after confirm is a transient read failure that
// must not dead-end onboarding: typing falls back to the check-in seam, and
// the copy says the items land in Receiving rather than pretending otherwise.
it('falls back to the disclosed Receiving check-in when rooms cannot load', async () => {
  const loadRooms = jest.fn().mockRejectedValue(new Error('offline'));
  const submitTypedItems = jest.fn();
  const submitTypedFallback = jest
    .fn()
    .mockResolvedValue({ lines_applied: 1, received_matched: 0 });
  const onDone = jest.fn();

  await render(
    <ItemsScreen
      loadRooms={loadRooms}
      onDone={onDone}
      scope={scope}
      submitTypedFallback={submitTypedFallback}
      submitTypedItems={submitTypedItems}
    />,
  );
  await waitFor(() => expect(screen.getByText(/Rooms are unavailable/)).toBeTruthy());
  expect(screen.getByText(/These land in Receiving to be placed\./)).toBeTruthy();

  await typeOneItem('Canned soup', '12');

  expect(submitTypedFallback).toHaveBeenCalledWith({
    lines: [{ mode: 'new', display_name: 'Canned soup', quantity: 12 }],
    requestKey: expect.stringMatching(/^onboarding-items:/),
  });
  expect(submitTypedItems).not.toHaveBeenCalled();
  expect(onDone).toHaveBeenCalledTimes(1);
});

// A brand-new room matches nothing, so the camera path's one Save button must
// CREATE the confirmed lines here (and still count any that did match).
it('saves a captured room by adding new lines and counting matched ones', async () => {
  const loadRooms = jest.fn().mockResolvedValue(oneRoom);
  const onDone = jest.fn();
  mockController.reviewItems = [
    {
      key: '0:Gloves',
      name: 'Gloves',
      quantity: 3,
      unit: 'each',
      countConfidence: 'high',
      suggestion: null,
      codes: [],
    },
    {
      key: '1:Soap',
      name: 'Soap',
      quantity: 2,
      unit: 'each',
      countConfidence: 'high',
      suggestion: {
        id: '99999999-9999-4999-8999-999999999999',
        name: 'Soap',
        score: 1,
        via: 'code',
      },
      codes: [],
    },
  ];
  mockController.addUnmatched.mockResolvedValue({ lines_applied: 1, item_ids: ['id-1'] });
  mockController.commitCount.mockResolvedValue({
    commit_id: 'commit-1',
    room_id: 'room-1',
    line_count: 1,
    applied: [{ inventory_item_id: '99999999-9999-4999-8999-999999999999', delta: 1 }],
  });

  await render(<ItemsScreen loadRooms={loadRooms} onDone={onDone} scope={scope} />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save 2 items' })).toBeTruthy());

  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save 2 items' }));
  });

  expect(mockController.addUnmatched).toHaveBeenCalledTimes(1);
  expect(mockController.commitCount).toHaveBeenCalledTimes(1);
  // 1 created + 1 counted on the only room finishes the step.
  expect(onDone).toHaveBeenCalledTimes(1);
});

const twoRooms = {
  buildings: [
    {
      ...oneRoom.buildings[0]!,
      rooms: [
        oneRoom.buildings[0]!.rooms[0]!,
        { ...oneRoom.buildings[0]!.rooms[0]!, id: 'room-2', name: 'Kitchen' },
      ],
    },
  ],
};

// Skipping while a typed save is still in flight used to fire a second advance
// when the save resolved — skipping the NEXT room entirely, or finishing the
// step early. The skip is disabled mid-save, and the guard on advance means a
// landed save moves exactly one room forward.
it('will not skip a room mid-save, and the landed save advances exactly one room', async () => {
  const loadRooms = jest.fn().mockResolvedValue(twoRooms);
  let finishSave: (receipt: { lines_applied: number; item_ids: string[] }) => void = () => {};
  const submitTypedItems = jest.fn(
    () =>
      new Promise<{ lines_applied: number; item_ids: string[] }>((resolve) => {
        finishSave = resolve;
      }),
  );
  const onDone = jest.fn();

  await render(
    <ItemsScreen
      loadRooms={loadRooms}
      onDone={onDone}
      scope={scope}
      submitTypedFallback={jest.fn()}
      submitTypedItems={submitTypedItems}
    />,
  );
  await waitFor(() => expect(screen.getByText(/They're added straight to Pantry\./)).toBeTruthy());

  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Type your items instead' }));
  });
  await fireEvent.changeText(screen.getByLabelText('Item 1 name'), 'Canned soup');
  await fireEvent.changeText(screen.getByLabelText('Item 1 quantity'), '12');
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save 1 item' }));
  });

  const skip = screen.getByRole('button', { name: "I'll do this later" });
  expect(skip.props.accessibilityState?.disabled).toBe(true);
  await act(async () => {
    await fireEvent.press(skip);
  });
  expect(screen.getByText(/They're added straight to Pantry\./)).toBeTruthy();

  await act(async () => {
    finishSave({ lines_applied: 1, item_ids: ['id-1'] });
  });

  await waitFor(() => expect(screen.getByText(/They're added straight to Kitchen\./)).toBeTruthy());
  expect(onDone).not.toHaveBeenCalled();
  expect(
    screen.getByRole('button', { name: "I'll do this later" }).props.accessibilityState?.disabled,
  ).toBe(false);
});

// A camera save whose add landed but whose count did not stays on the room
// (the controller's error shows, the count can be retried against lines that
// are still on screen), and the landed add still counts toward finishing.
it('keeps a part-failed camera save on the room and still counts what landed', async () => {
  const loadRooms = jest.fn().mockResolvedValue(oneRoom);
  const onDone = jest.fn();
  mockController.reviewItems = [
    {
      key: '0:Gloves',
      name: 'Gloves',
      quantity: 3,
      unit: 'each',
      countConfidence: 'high',
      suggestion: null,
      codes: [],
    },
    {
      key: '1:Soap',
      name: 'Soap',
      quantity: 2,
      unit: 'each',
      countConfidence: 'high',
      suggestion: {
        id: '99999999-9999-4999-8999-999999999999',
        name: 'Soap',
        score: 1,
        via: 'code',
      },
      codes: [],
    },
  ];
  mockController.addUnmatched.mockResolvedValue({ lines_applied: 1, item_ids: ['id-1'] });
  // The controller reports a failed count as null after surfacing its error.
  mockController.commitCount.mockResolvedValue(null);

  await render(<ItemsScreen loadRooms={loadRooms} onDone={onDone} scope={scope} />);
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save 2 items' })).toBeTruthy());

  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: 'Save 2 items' }));
  });

  expect(mockController.addUnmatched).toHaveBeenCalledTimes(1);
  expect(mockController.commitCount).toHaveBeenCalledTimes(1);
  expect(onDone).not.toHaveBeenCalled();

  // Skipping afterwards finishes: one item landed, so the step is not blocked.
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: "I'll do this later" }));
  });
  expect(screen.queryByText(/Add at least one item to finish/)).toBeNull();
  expect(onDone).toHaveBeenCalledTimes(1);
});

// The Receiving fallback goes through the strict name matcher. A miss comes
// back as HTTP 200 with nothing applied; that must read as "not saved", keep
// the form on screen, and count nothing toward finishing.
it('keeps the typed form and counts nothing when the Receiving fallback matched no product', async () => {
  const loadRooms = jest.fn().mockRejectedValue(new Error('offline'));
  const submitTypedFallback = jest
    .fn()
    .mockResolvedValue({ lines_applied: 0, received_matched: 0, unmatched: ['Canned soup'] });
  const onDone = jest.fn();

  await render(
    <ItemsScreen
      loadRooms={loadRooms}
      onDone={onDone}
      scope={scope}
      submitTypedFallback={submitTypedFallback}
      submitTypedItems={jest.fn()}
    />,
  );
  await waitFor(() => expect(screen.getByText(/Rooms are unavailable/)).toBeTruthy());

  await typeOneItem('Canned soup', '12');

  expect(
    screen.getByText(
      "Canned soup didn't match a product. Try the name as it appears on the shelf.",
    ),
  ).toBeTruthy();
  expect(screen.getByLabelText('Item 1 name').props.value).toBe('Canned soup');
  expect(onDone).not.toHaveBeenCalled();

  // Skipping now must block: nothing landed.
  await act(async () => {
    await fireEvent.press(screen.getByRole('button', { name: "I'll do this later" }));
  });
  expect(screen.getByText(/Add at least one item to finish/)).toBeTruthy();
  expect(onDone).not.toHaveBeenCalled();
});
