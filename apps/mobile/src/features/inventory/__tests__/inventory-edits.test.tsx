import { fireEvent, render, screen, waitFor } from '@testing-library/react-native';
import { loadInventory, setStockLimit } from '../../../lib/api/inventory';
import { inventoryPage, moveInventoryItem } from '../../../test/tracking-fixtures';
import { ItemIdentityPicker } from '../item-identity-picker';
import { StockLimitForm } from '../stock-limit-form';

jest.mock('../../../lib/api/inventory', () => ({
  loadInventory: jest.fn(),
  setStockLimit: jest.fn(),
}));
beforeEach(() => jest.clearAllMocks());

it('requires explicit unit confirmation while keeping the provisional quantity', async () => {
  jest
    .mocked(loadInventory)
    .mockResolvedValue({ ...inventoryPage, items: [{ ...moveInventoryItem, unit: 'boxes' }] });
  const onPick = jest.fn();
  await render(
    <ItemIdentityPicker
      scope={{ userId: 'u1', organizationId: 'o1' }}
      roomId="r1"
      currentUnit="each"
      quantity={7}
      onPick={onPick}
      onCancel={jest.fn()}
    />,
  );
  await fireEvent.press(await screen.findByRole('radio', { name: 'Gloves · boxes' }));
  expect(onPick).not.toHaveBeenCalled();
  await fireEvent.press(screen.getByRole('button', { name: 'Use this item' }));
  expect(onPick).not.toHaveBeenCalled();
  expect(screen.getByText(/Keep 7 boxes/)).toBeTruthy();
  await fireEvent.press(screen.getByRole('button', { name: 'Use boxes' }));
  expect(onPick).toHaveBeenCalledWith({ id: moveInventoryItem.id, name: 'Gloves', unit: 'boxes' });
});

it('does not show a previous tenant’s identity choices while the next search loads', async () => {
  jest
    .mocked(loadInventory)
    .mockResolvedValueOnce(inventoryPage)
    .mockImplementationOnce(() => new Promise(() => {}));
  const props = {
    roomId: 'r1',
    currentUnit: 'each',
    quantity: 7,
    onPick: jest.fn(),
    onCancel: jest.fn(),
  };
  const view = await render(
    <ItemIdentityPicker {...props} scope={{ userId: 'u1', organizationId: 'o1' }} />,
  );
  await fireEvent.press(await screen.findByRole('radio', { name: /Gloves ·/ }));
  await view.rerender(
    <ItemIdentityPicker {...props} scope={{ userId: 'u2', organizationId: 'o2' }} />,
  );
  expect(screen.queryByRole('radio', { name: /Gloves ·/ })).toBeNull();
  expect(screen.queryByRole('button', { name: 'Use this item' })).toBeNull();
});

it('preserves a stock-limit draft after a failed save and refreshes only after success', async () => {
  jest
    .mocked(setStockLimit)
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({} as never);
  const onSaved = jest.fn().mockResolvedValue(undefined);
  await render(<StockLimitForm itemId="i1" par={null} unit="each" onSaved={onSaved} />);
  await fireEvent.press(screen.getByRole('button', { name: 'Set stock limit' }));
  await fireEvent.changeText(screen.getByLabelText('Minimum to keep (each)'), '12');
  await fireEvent.press(screen.getByRole('button', { name: 'Save stock limit' }));
  expect(await screen.findByRole('alert')).toHaveTextContent(/Could not save/);
  expect(onSaved).not.toHaveBeenCalled();
  expect(screen.getByLabelText('Minimum to keep (each)').props.value).toBe('12');
  await fireEvent.press(screen.getByRole('button', { name: 'Save stock limit' }));
  await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
  expect(setStockLimit).toHaveBeenLastCalledWith({ itemId: 'i1', par: 12 });
});
