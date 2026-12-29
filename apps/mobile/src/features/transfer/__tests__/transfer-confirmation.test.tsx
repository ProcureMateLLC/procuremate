import type { MobileMoveAction } from '@procuremate/shared-types';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react-native';

import { eventHandler } from '../../../test/event-handler';
import {
  moveConfirmationIntent,
  TransferConfirmation,
  type TransferConfirmationIntent,
} from '../transfer-confirmation';

const intent: TransferConfirmationIntent = {
  fromRoomName: 'Storage',
  productName: 'Gloves',
  quantity: 4,
  toRoomName: 'Pantry',
};

async function renderConfirmation(
  overrides: Partial<Parameters<typeof TransferConfirmation>[0]> = {},
): Promise<Readonly<{ onCancel: jest.Mock; onConfirm: jest.Mock<Promise<void>, []> }>> {
  const onCancel = jest.fn();
  const onConfirm = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
  await render(
    <TransferConfirmation
      intent={intent}
      onCancel={onCancel}
      onConfirm={onConfirm}
      pending={false}
      problem={null}
      {...overrides}
    />,
  );
  return { onCancel, onConfirm };
}

afterEach(async () => {
  await cleanup();
});

test('states the move as one question a facility user can answer', async () => {
  await renderConfirmation();

  expect(
    screen.getByRole('header', { name: 'Move 4 Gloves from Storage to Pantry?' }),
  ).toBeTruthy();
  expect(
    screen.getByText('Counts change only after ProcureMate confirms the transfer.'),
  ).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Move 4' })).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Cancel' })).toBeTruthy();
  expect(screen.getByLabelText('Storage: minus 4. Pantry: plus 4.')).toBeTruthy();
  expect(screen.getByText('−4')).toBeTruthy();
  expect(screen.getByText('+4')).toBeTruthy();
  expect(screen.queryByRole('alert')).toBeNull();
});

test('confirm calls through exactly once even when pressed again before the move settles', async () => {
  let finishMove: () => void = () => {};
  const onConfirm = jest.fn<Promise<void>, []>(
    () =>
      new Promise<void>((resolve) => {
        finishMove = resolve;
      }),
  );
  const { onCancel } = await renderConfirmation({ onConfirm });

  const press = eventHandler(screen.getByRole('button', { name: 'Move 4' }), 'onPress');
  await act(async () => {
    void press();
    void press();
    await Promise.resolve();
  });

  expect(onConfirm).toHaveBeenCalledTimes(1);
  expect(screen.getByRole('button', { name: 'Moving 4' })).toHaveProp('accessibilityState', {
    busy: true,
    disabled: true,
  });
  expect(onCancel).not.toHaveBeenCalled();

  await act(async () => {
    finishMove();
    await Promise.resolve();
  });

  expect(screen.getByRole('button', { name: 'Move 4' })).toHaveProp('accessibilityState', {
    busy: false,
    disabled: false,
  });
});

test('holds both controls while the caller reports the move in flight', async () => {
  const { onCancel, onConfirm } = await renderConfirmation({ pending: true });

  const confirm = screen.getByRole('button', { name: 'Moving 4' });
  const cancel = screen.getByRole('button', { name: 'Cancel' });
  expect(confirm).toHaveProp('accessibilityState', { busy: true, disabled: true });
  expect(cancel).toHaveProp('accessibilityState', { busy: false, disabled: true });

  await fireEvent.press(confirm);
  await fireEvent.press(cancel);

  expect(onConfirm).not.toHaveBeenCalled();
  expect(onCancel).not.toHaveBeenCalled();
});

test('cancel backs out without moving anything', async () => {
  const { onCancel, onConfirm } = await renderConfirmation();

  await fireEvent.press(screen.getByRole('button', { name: 'Cancel' }));

  expect(onCancel).toHaveBeenCalledTimes(1);
  expect(onConfirm).not.toHaveBeenCalled();
});

test('announces a refused move next to the controls instead of dropping it', async () => {
  await renderConfirmation({ problem: 'Storage has only 2 Gloves right now.' });

  const alert = screen.getByRole('alert');
  expect(alert).toHaveTextContent('Storage has only 2 Gloves right now.');
  expect(alert).toHaveProp('accessibilityLiveRegion', 'polite');
  expect(screen.getByRole('button', { name: 'Move 4' })).toHaveProp('accessibilityState', {
    busy: false,
    disabled: false,
  });
});

describe('moveConfirmationIntent', () => {
  const move: MobileMoveAction = {
    id: 'building-1:gloves',
    productName: 'Gloves',
    buildingName: 'Main building',
    fromItemId: '22222222-2222-4222-8222-222222222222',
    fromRoomName: 'Storage',
    toRoomId: '66666666-6666-4666-8666-666666666666',
    toRoomName: 'Pantry',
    quantity: 4,
  };

  test('keeps only what the question needs from a Buy board move', () => {
    expect(moveConfirmationIntent(move)).toEqual({
      fromRoomName: 'Storage',
      productName: 'Gloves',
      quantity: 4,
      toRoomName: 'Pantry',
    });
  });

  test.each([
    [
      'a single unit',
      { ...move, quantity: 1 },
      'Move 1 Gloves from Storage to Pantry?',
      'Move 1',
      'Moving 1',
    ],
    [
      'a multi-word product between multi-word rooms',
      {
        ...move,
        productName: 'Paper towels',
        fromRoomName: 'Loading dock',
        toRoomName: 'Floor 2 supply closet',
        quantity: 12,
      },
      'Move 12 Paper towels from Loading dock to Floor 2 supply closet?',
      'Move 12',
      'Moving 12',
    ],
  ])(
    'reads the question and both button labels for %s',
    async (_label, action, question, confirmLabel, pendingLabel) => {
      const onConfirm = jest.fn<Promise<void>, []>().mockResolvedValue(undefined);
      const view = await render(
        <TransferConfirmation
          intent={moveConfirmationIntent(action)}
          onCancel={jest.fn()}
          onConfirm={onConfirm}
          pending={false}
          problem={null}
        />,
      );

      expect(screen.getByRole('header', { name: question })).toBeTruthy();
      expect(screen.getByRole('button', { name: confirmLabel })).toBeTruthy();

      await view.rerender(
        <TransferConfirmation
          intent={moveConfirmationIntent(action)}
          onCancel={jest.fn()}
          onConfirm={onConfirm}
          pending
          problem={null}
        />,
      );

      expect(screen.getByRole('button', { name: pendingLabel })).toBeTruthy();
    },
  );
});
