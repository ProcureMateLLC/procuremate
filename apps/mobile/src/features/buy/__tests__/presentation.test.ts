import { packNoun } from '../presentation';

it.each([
  [1, 1, 'unit'],
  [3, 1, 'units'],
  [1, 24, 'pack'],
  [2, 24, 'packs'],
] as const)('calls %i bought at a pack size of %i "%s"', (count, packSize, noun) => {
  expect(packNoun(count, packSize)).toBe(noun);
});
