import type { MobileActions } from '@procuremate/shared-types';

import { loadActions, mobileActionsSchema } from '../actions';

const ids = {
  canonical: '11111111-1111-4111-8111-111111111111',
  inventory: '22222222-2222-4222-8222-222222222222',
  recommendation: '33333333-3333-4333-8333-333333333333',
  sourceItem: '44444444-4444-4444-8444-444444444444',
  room: '55555555-5555-4555-8555-555555555555',
  order: '66666666-6666-4666-8666-666666666666',
} as const;

const validActions: MobileActions = {
  buys: [
    {
      id: 'building-1:canonical-gloves',
      canonicalItemId: ids.canonical,
      inventoryItemId: ids.inventory,
      recommendationId: ids.recommendation,
      productName: 'Gloves',
      buildingName: 'Main',
      onHand: 2,
      par: 8,
      buyQuantity: 6,
      urgency: 'critical',
      offer: {
        vendorName: 'Supply Co',
        unitPrice: 4,
        landedCost: 4.5,
        estimatedAnnualSavings: 120,
        sourceUrl: 'https://supplier.example/gloves',
      },
      allowedActions: ['approve', 'dismiss'],
    },
  ],
  moves: [
    {
      id: 'building-1:canonical-wipes:item-stock:room-clinic',
      productName: 'Wipes',
      buildingName: 'Main',
      fromItemId: ids.sourceItem,
      fromRoomName: 'Stock room',
      toRoomId: ids.room,
      toRoomName: 'Clinic',
      quantity: 4,
    },
  ],
  orders: [
    {
      id: ids.order,
      productName: 'Soap',
      vendorName: 'Supply Co',
      status: 'accepted',
      expectedQuantity: 12,
      receivedQuantity: null,
      updatedAt: '2026-07-29T12:00:00.000Z',
      allowedActions: ['mark-purchased'],
    },
  ],
};

it('loads actions through the abortable read adapter', async () => {
  const signal = new AbortController().signal;
  const get = jest.fn().mockResolvedValue(validActions);

  await expect(loadActions({ client: { get }, signal })).resolves.toEqual(validActions);
  expect(get).toHaveBeenCalledWith('/api/mobile/actions', mobileActionsSchema, { signal });
});

it('exact-parses the supported source-backed action contract', () => {
  expect(mobileActionsSchema.parse(validActions)).toEqual(validActions);
  expect(mobileActionsSchema.safeParse({ ...validActions, cart: [] }).success).toBe(false);
});

it.each([
  ['negative on-hand', { ...validActions.buys[0]!, onHand: -1 }],
  ['non-finite par', { ...validActions.buys[0]!, par: Number.POSITIVE_INFINITY }],
  ['non-finite buy quantity', { ...validActions.buys[0]!, buyQuantity: Number.NaN }],
  ['zero buy quantity', { ...validActions.buys[0]!, buyQuantity: 0 }],
  [
    'negative unit price',
    {
      ...validActions.buys[0]!,
      offer: { ...validActions.buys[0]!.offer!, unitPrice: -1 },
    },
  ],
  [
    'non-finite landed cost',
    {
      ...validActions.buys[0]!,
      offer: { ...validActions.buys[0]!.offer!, landedCost: Number.POSITIVE_INFINITY },
    },
  ],
  [
    'negative savings',
    {
      ...validActions.buys[0]!,
      offer: { ...validActions.buys[0]!.offer!, estimatedAnnualSavings: -1 },
    },
  ],
])('rejects malformed Buy money or quantity: %s', (_label, buy) => {
  expect(mobileActionsSchema.safeParse({ ...validActions, buys: [buy] }).success).toBe(false);
});

it.each([
  ['negative move quantity', { ...validActions.moves[0]!, quantity: -1 }],
  ['non-finite move quantity', { ...validActions.moves[0]!, quantity: Number.NaN }],
  ['zero move quantity', { ...validActions.moves[0]!, quantity: 0 }],
])('rejects malformed Move quantity: %s', (_label, move) => {
  expect(mobileActionsSchema.safeParse({ ...validActions, moves: [move] }).success).toBe(false);
});

it.each([
  ['negative expected quantity', { ...validActions.orders[0]!, expectedQuantity: -1 }],
  ['zero expected quantity', { ...validActions.orders[0]!, expectedQuantity: 0 }],
  [
    'non-finite received quantity',
    { ...validActions.orders[0]!, receivedQuantity: Number.POSITIVE_INFINITY },
  ],
])('rejects malformed order quantity: %s', (_label, order) => {
  expect(mobileActionsSchema.safeParse({ ...validActions, orders: [order] }).success).toBe(false);
});

it.each([
  'javascript:alert(1)',
  'data:text/html,unsafe',
  '//evil.example/product',
  'https://trusted.example@evil.example/product',
  'https://trusted.example\\@evil.example/product',
  'https://supplier.example/\nproduct',
  'ftp://supplier.example/product',
  '/relative/product',
])('rejects an unsafe offer URL: %s', (sourceUrl) => {
  const buy = {
    ...validActions.buys[0]!,
    offer: { ...validActions.buys[0]!.offer!, sourceUrl },
  };
  expect(mobileActionsSchema.safeParse({ ...validActions, buys: [buy] }).success).toBe(false);
});

it.each([
  ['unsupported urgency', { ...validActions.buys[0]!, urgency: 'urgent' }],
  [
    'unsupported recommendation action metadata',
    { ...validActions.buys[0]!, allowedActions: ['buy-now'] },
  ],
  ['missing inventory id', { ...validActions.buys[0]!, inventoryItemId: '' }],
  ['missing recommendation id value', { ...validActions.buys[0]!, recommendationId: '' }],
  ['malformed canonical id', { ...validActions.buys[0]!, canonicalItemId: 'canonical-gloves' }],
])('rejects malformed Buy identity or enum: %s', (_label, buy) => {
  expect(mobileActionsSchema.safeParse({ ...validActions, buys: [buy] }).success).toBe(false);
});

it.each([
  ['unsupported order status', { ...validActions.orders[0]!, status: 'active' }],
  [
    'unsupported order action metadata',
    { ...validActions.orders[0]!, allowedActions: ['buy-now'] },
  ],
  [
    'missing order action metadata',
    Object.fromEntries(
      Object.entries(validActions.orders[0]!).filter(([key]) => key !== 'allowedActions'),
    ),
  ],
  ['missing order id', { ...validActions.orders[0]!, id: '' }],
  ['malformed timestamp', { ...validActions.orders[0]!, updatedAt: 'yesterday' }],
])('rejects malformed order identity or enum: %s', (_label, order) => {
  expect(mobileActionsSchema.safeParse({ ...validActions, orders: [order] }).success).toBe(false);
});
