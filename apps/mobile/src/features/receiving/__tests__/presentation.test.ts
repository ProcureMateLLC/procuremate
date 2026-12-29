import { expectedQuantityLabel, stockQuantityLabel } from '../presentation';

it('uses truthful quantity copy without inventing delivery data', () => {
  expect(expectedQuantityLabel(12)).toBe('12 expected');
  expect(expectedQuantityLabel(null)).toBe('Expected quantity not recorded');
  expect(stockQuantityLabel(7)).toBe('7 in Receiving');
});
