import { expect, it } from 'vitest';
import { parseSquareEvent } from '../events';
const event = {
  merchant_id: 'MERCHANT',
  event_id: 'EVENT',
  type: 'payment.updated',
  created_at: '2026-10-27T00:00:00Z',
  data: {
    type: 'payment',
    id: 'PAYMENT',
    object: {
      payment: {
        id: 'PAYMENT',
        location_id: 'LOC',
        customer_id: 'private',
        card_details: { card: { last_4: '1234' } },
      },
    },
  },
};
it('retains only read hints and no payment/card/customer authority', () => {
  expect(parseSquareEvent(event)?.hints).toEqual([
    { locationId: 'LOC', hint: { version: 'square-hint-v1', kind: 'payment', id: 'PAYMENT' } },
  ]);
  expect(JSON.stringify(parseSquareEvent(event))).not.toMatch(/private|1234|card_details/);
  expect(() => parseSquareEvent({ ...event, data: { ...event.data, id: 'OTHER' } })).toThrow();
});
it('deduplicates multiple count states for one variation without manufacturing zero or a sale', () => {
  const input = {
    ...event,
    type: 'inventory.count.updated',
    data: {
      id: 'COUNTS',
      type: 'inventory_counts',
      object: {
        inventory_counts: [
          { catalog_object_id: 'ITEM', location_id: 'LOC', quantity: '5', state: 'IN_STOCK' },
          { catalog_object_id: 'ITEM', location_id: 'LOC', quantity: '25', state: 'SOLD' },
        ],
      },
    },
  };
  expect(parseSquareEvent(input)?.hints).toEqual([
    {
      locationId: 'LOC',
      hint: { version: 'square-hint-v1', kind: 'count', id: 'ITEM', locationId: 'LOC' },
    },
  ]);
  expect(parseSquareEvent({ ...event, type: 'bank_account.created' })).toBeNull();
});
