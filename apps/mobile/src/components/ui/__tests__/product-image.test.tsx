import { render, screen, waitFor } from '@testing-library/react-native';
import { ProductImage } from '../product-image';
import { loadProductImage } from '../../../lib/api/product-image';
jest.mock('../../../lib/api/product-image', () => ({ loadProductImage: jest.fn() }));
const load = jest.mocked(loadProductImage);
beforeEach(() => load.mockReset());
it('never presents a category icon as a product photograph', async () => {
  await render(<ProductImage name="Gloves" sourceUrl={null} />);
  expect(load).not.toHaveBeenCalled();
  expect(screen.queryByLabelText('Gloves product photo')).toBeNull();
});
it('renders only the authenticated supplier image and cancels on unmount', async () => {
  load.mockResolvedValue('data:image/png;base64,YQ==');
  const result = await render(
    <ProductImage name="Gloves" sourceUrl="https://supplier.test/gloves" />,
  );
  expect(await screen.findByLabelText('Gloves product photo')).toBeTruthy();
  const signal = load.mock.calls[0]![1];
  await result.unmount();
  expect(signal.aborted).toBe(true);
});
it('keeps a neutral fallback when the supplier has no valid image', async () => {
  load.mockResolvedValue(null);
  await render(<ProductImage name="Gloves" sourceUrl="https://supplier.test/gloves" />);
  await waitFor(() => expect(load).toHaveBeenCalledTimes(1));
  expect(screen.queryByLabelText('Gloves product photo')).toBeNull();
});
