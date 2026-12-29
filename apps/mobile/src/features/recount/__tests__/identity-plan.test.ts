import { planIdentityCounts } from '../identity-plan';

const lines = [
  { id: 'masks', name: 'Face masks', quantityOnHand: 12 },
  { id: 'gloves', name: 'Nitrile gloves', quantityOnHand: 3 },
];
it('preserves the corrected count and clears the mistaken count in one plan', () => {
  expect(
    planIdentityCounts(
      lines,
      { masks: '12', gloves: '3' },
      {
        masks: { id: 'gloves', name: 'Nitrile gloves', unit: 'box' },
      },
    ),
  ).toEqual([
    { inventory_item_id: 'masks', counted_quantity: 0 },
    { inventory_item_id: 'gloves', counted_quantity: 12 },
  ]);
});
it('refuses conflicting corrections rather than silently overwriting a count', () => {
  expect(() =>
    planIdentityCounts(
      lines,
      { masks: '12', gloves: '3' },
      {
        masks: { id: 'gloves', name: 'Nitrile gloves', unit: 'box' },
        gloves: { id: 'masks', name: 'Face masks', unit: 'box' },
      },
    ),
  ).toThrow('Two corrections');
});
it('requires new names to resolve before the atomic count', () => {
  expect(() =>
    planIdentityCounts(
      lines,
      { masks: '12', gloves: '3' },
      {
        masks: { id: null, name: 'Wipes', unit: 'box' },
      },
    ),
  ).toThrow('Name the new item');
});
