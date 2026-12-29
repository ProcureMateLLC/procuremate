import { fireEvent, render, screen } from '@testing-library/react-native';
import { receiveDeliveryException } from '../../../lib/api/delivery-exceptions';
import { DeliveryExceptionForm } from '../delivery-exception-form';
jest.mock('../../../lib/api/delivery-exceptions', () => ({ receiveDeliveryException: jest.fn() }));
const receive = jest.mocked(receiveDeliveryException);
const delivery = {
  id: '11111111-1111-4111-8111-111111111111',
  inventoryItemId: '22222222-2222-4222-8222-222222222222',
  productName: 'Gloves',
  expectedQuantity: 10,
  category: null,
};
beforeEach(() => receive.mockReset());
it('submits wrong goods as zero usable stock and requires rejected units', async () => {
  const saved = jest.fn().mockResolvedValue(undefined);
  receive.mockResolvedValue({ exception_id: delivery.id });
  await render(<DeliveryExceptionForm delivery={delivery} onCancel={jest.fn()} onSaved={saved} />);
  await fireEvent.press(screen.getByRole('button', { name: 'Wrong item' }));
  expect(screen.getByRole('button', { name: 'Save delivery problem' })).toBeDisabled();
  await fireEvent.changeText(screen.getByLabelText('Wrong units received'), '10');
  await fireEvent.press(screen.getByRole('button', { name: 'Save delivery problem' }));
  expect(receive).toHaveBeenCalledWith(
    expect.objectContaining({ kind: 'wrong_item', usableQuantity: 0, rejectedQuantity: 10 }),
    expect.any(String),
  );
  expect(saved).toHaveBeenCalledTimes(1);
});
it('keeps the exact command and request key for a retry after a lost response', async () => {
  receive
    .mockRejectedValueOnce(new Error('Connection lost'))
    .mockResolvedValue({ exception_id: delivery.id });
  await render(
    <DeliveryExceptionForm
      delivery={delivery}
      onCancel={jest.fn()}
      onSaved={jest.fn().mockResolvedValue(undefined)}
    />,
  );
  await fireEvent.changeText(screen.getByLabelText('Usable units received'), '7');
  await fireEvent.press(screen.getByRole('button', { name: 'Save delivery problem' }));
  expect(await screen.findByText('Connection lost')).toBeTruthy();
  expect(screen.getByLabelText('Usable units received').props.editable).toBe(false);
  await fireEvent.press(screen.getByRole('button', { name: 'Try again' }));
  expect(receive.mock.calls[1]).toEqual(receive.mock.calls[0]);
});

it('unlocks a known validation refusal so the delivery can be corrected', async () => {
  receive
    .mockRejectedValueOnce({ kind: 'validation', status: 422, message: 'Check quantities' })
    .mockResolvedValue({ exception_id: delivery.id });
  await render(
    <DeliveryExceptionForm
      delivery={delivery}
      onCancel={jest.fn()}
      onSaved={jest.fn().mockResolvedValue(undefined)}
    />,
  );
  await fireEvent.changeText(screen.getByLabelText('Usable units received'), '7');
  await fireEvent.press(screen.getByRole('button', { name: 'Save delivery problem' }));
  expect(await screen.findByText('Check quantities')).toBeTruthy();
  expect(screen.getByLabelText('Usable units received').props.editable).toBe(true);
  await fireEvent.changeText(screen.getByLabelText('Usable units received'), '6');
  await fireEvent.press(screen.getByRole('button', { name: 'Save delivery problem' }));
  expect(receive.mock.calls[1]?.[0].usableQuantity).toBe(6);
  expect(receive.mock.calls[1]?.[1]).not.toBe(receive.mock.calls[0]?.[1]);
});
