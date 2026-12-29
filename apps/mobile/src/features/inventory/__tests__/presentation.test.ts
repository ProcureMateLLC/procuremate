import { moveInventoryItem } from '../../../test/tracking-fixtures';
import {
  dedupeInventoryItems,
  inventoryStatusPresentation,
  itemStatusPresentation,
  itemVerdictPresentation,
} from '../presentation';

it.each([null, 0])('does not call unmeasured stock healthy at par %s', (par) => {
  expect(inventoryStatusPresentation({ par, status: 'plenty', verdict: 'ok' })).toEqual({
    kind: 'neutral',
    label: 'Set stock limit',
  });
});

it('uses the engine move instead of a second low-stock badge', () => {
  expect(inventoryStatusPresentation({ par: 8, status: 'getting_low', verdict: 'move' })).toEqual({
    kind: 'move',
    label: 'Move',
  });
});

it.each([
  ['running_low', { kind: 'critical', label: 'Critical' }],
  ['getting_low', { kind: 'low', label: 'Low' }],
  ['plenty', { kind: 'healthy', label: 'Good' }],
  ['overstocked', { kind: 'healthy', label: 'Overstocked' }],
  ['help_me', { kind: 'low', label: 'Needs help' }],
] as const)('presents the server status %s', (status, expected) => {
  expect(itemStatusPresentation(status)).toEqual(expected);
});

it.each([
  ['restock', { kind: 'buy', label: 'Buy' }],
  ['move', { kind: 'move', label: 'Move' }],
  ['ok', { kind: 'healthy', label: 'OK' }],
] as const)('presents the server verdict %s', (verdict, expected) => {
  expect(itemVerdictPresentation(verdict)).toEqual(expected);
});

it('deduplicates a cursor item repeated across inventory pages', () => {
  expect(
    dedupeInventoryItems([moveInventoryItem, { ...moveInventoryItem, displayName: 'Gloves' }]),
  ).toEqual([moveInventoryItem]);
});
