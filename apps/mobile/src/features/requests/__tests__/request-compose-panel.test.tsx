import type { MobileRequestCompose } from '@procuremate/shared-types';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react-native';

import { RequestComposePanel } from '../request-compose-panel';

const sourceId = '11111111-1111-4111-8111-111111111111';
const productId = '22222222-2222-4222-8222-222222222222';
const compose: MobileRequestCompose = {
  sources: [{ id: sourceId, name: 'Harbor' }],
  defaultSourceId: sourceId,
  usuals: [{ productKey: productId, productName: 'Gloves', suggestedQuantity: 4 }],
  catalog: [
    { productKey: productId, productName: 'Gloves', suggestedQuantity: 4 },
    {
      productKey: '33333333-3333-4333-8333-333333333333',
      productName: 'Masks',
      suggestedQuantity: null,
    },
  ],
};

it('builds a controlled deduplicated basket and submits only server-scoped request fields', async () => {
  const onCreate = jest.fn().mockResolvedValue({ requested: 2, skipped: [] });
  const onCreated = jest.fn().mockResolvedValue(undefined);
  await render(<RequestComposePanel compose={compose} onCreate={onCreate} onCreated={onCreated} />);

  await fireEvent.press(screen.getByRole('button', { name: 'New request' }));
  await fireEvent.changeText(screen.getByLabelText('Requested quantity'), '3');
  await fireEvent.press(screen.getByRole('button', { name: 'Add Gloves' }));
  await fireEvent.changeText(screen.getByLabelText('Requested quantity'), '5');
  await fireEvent.press(screen.getByRole('button', { name: 'Add Gloves' }));
  expect(screen.getByText('5 × Gloves')).toBeTruthy();
  expect(screen.queryByText('3 × Gloves')).toBeNull();

  await fireEvent.changeText(screen.getByLabelText('New item name'), '  Reusable cups  ');
  await fireEvent.changeText(screen.getByLabelText('Requested quantity'), '2');
  await fireEvent.press(screen.getByRole('button', { name: 'Add new item' }));
  await fireEvent.changeText(screen.getByLabelText('Request note'), '  Evening shift  ');
  await fireEvent.press(screen.getByRole('button', { name: 'Send request' }));

  await waitFor(() => expect(onCreate).toHaveBeenCalledTimes(1));
  expect(onCreate).toHaveBeenCalledWith(
    {
      fromLocationId: sourceId,
      items: [
        { productKey: productId, productName: 'Gloves', quantity: 5 },
        { productKey: null, productName: 'Reusable cups', quantity: 2 },
      ],
      note: 'Evening shift',
    },
    expect.stringMatching(/^request-create-/),
  );
  expect(onCreated).toHaveBeenCalledTimes(1);
});

it('blocks empty/invalid submissions and prevents a duplicate in-flight request', async () => {
  let finish: (() => void) | undefined;
  const onCreate = jest.fn().mockReturnValue(
    new Promise((resolve) => {
      finish = () => resolve({ requested: 1, skipped: [] });
    }),
  );
  await render(<RequestComposePanel compose={compose} onCreate={onCreate} onCreated={jest.fn()} />);
  await fireEvent.press(screen.getByRole('button', { name: 'New request' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Send request' }));
  expect(screen.getByRole('alert')).toHaveTextContent(/add at least one item/i);

  await fireEvent.changeText(screen.getByLabelText('Requested quantity'), '1.5');
  await fireEvent.press(screen.getByRole('button', { name: 'Add Gloves' }));
  expect(screen.getByRole('alert')).toHaveTextContent(/whole quantity/i);
  await fireEvent.changeText(screen.getByLabelText('Requested quantity'), '1');
  await fireEvent.press(screen.getByRole('button', { name: 'Add Gloves' }));
  const send = screen.getByRole('button', { name: 'Send request' });
  await fireEvent.press(send);
  await fireEvent.press(send);
  expect(onCreate).toHaveBeenCalledTimes(1);
  await act(async () => finish?.());
});

it('reports partial outcomes instead of claiming every line succeeded', async () => {
  const onCreate = jest.fn().mockResolvedValue({
    requested: 1,
    skipped: [{ productKey: null, productName: 'Unknown', reason: 'not stocked' }],
  });
  await render(<RequestComposePanel compose={compose} onCreate={onCreate} onCreated={jest.fn()} />);
  await fireEvent.press(screen.getByRole('button', { name: 'New request' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Add Gloves' }));
  await fireEvent.changeText(screen.getByLabelText('New item name'), 'Unknown');
  await fireEvent.press(screen.getByRole('button', { name: 'Add new item' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Send request' }));
  expect(await screen.findByText('1 sent; 1 could not be requested.')).toBeTruthy();
});

it('replays an uncertain request with the frozen original basket and durable key', async () => {
  const onCreate = jest
    .fn()
    .mockRejectedValueOnce({ kind: 'timeout', message: 'Response lost' })
    .mockResolvedValue({ requested: 1, skipped: [] });
  await render(<RequestComposePanel compose={compose} onCreate={onCreate} onCreated={jest.fn()} />);
  await fireEvent.press(screen.getByRole('button', { name: 'New request' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Add Gloves' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Send request' }));
  expect(await screen.findByText('Response lost')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'Increase Gloves' })).toBeDisabled();
  expect(screen.getByLabelText('Request note').props.editable).toBe(false);
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(onCreate.mock.calls[1]).toEqual(onCreate.mock.calls[0]);
});
it('allows correcting a known validation refusal with a fresh request key', async () => {
  const onCreate = jest
    .fn()
    .mockRejectedValueOnce({ kind: 'validation', status: 422, message: 'No request created' })
    .mockResolvedValue({ requested: 1, skipped: [] });
  await render(<RequestComposePanel compose={compose} onCreate={onCreate} onCreated={jest.fn()} />);
  await fireEvent.press(screen.getByRole('button', { name: 'New request' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Add Gloves' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Send request' }));
  expect(await screen.findByText('No request created')).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Increase Gloves' }));
  await fireEvent.press(screen.getByRole('button', { name: 'Send request' }));
  expect(onCreate.mock.calls[1]?.[0].items[0].quantity).toBe(2);
  expect(onCreate.mock.calls[1]?.[1]).not.toBe(onCreate.mock.calls[0]?.[1]);
});
