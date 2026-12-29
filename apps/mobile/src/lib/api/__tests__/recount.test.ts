import type { MobileRecountPlan } from '@procuremate/shared-types';
import type { z } from 'zod';

import type { ApiClient } from '../client';
import { loadRecountPlan, mobileRecountPlanSchema } from '../recount';

const SUPPLY_ID = '44444444-4444-4444-8444-444444444444';
const CLOSET_ID = '55555555-5555-4555-8555-555555555555';

const plan: MobileRecountPlan = {
  generatedAt: '2026-09-02T12:00:00.000Z',
  rooms: [
    {
      id: CLOSET_ID,
      name: 'Closet',
      buildingName: 'Main',
      // Never counted but nothing stocked: the server keeps it in the plan
      // without suggesting it.
      itemCount: 0,
      lastCountedAt: null,
      freshness: { tier: 'never', label: 'Never counted', sublabel: null },
      suggested: false,
    },
    {
      id: SUPPLY_ID,
      name: 'Supply',
      buildingName: 'Main',
      itemCount: 12,
      lastCountedAt: '2026-08-30T09:00:00.000Z',
      freshness: {
        tier: 'fresh',
        label: 'Counted 3 days ago',
        sublabel: 'Last count found 3 differences',
      },
      suggested: false,
    },
  ],
};

/** Parses the payload through whatever schema the adapter hands it, exactly as the real client does. */
function clientFor(payload: unknown) {
  return {
    get: jest.fn(async (_path: string, schema: z.ZodType<unknown>) => schema.parse(payload)),
  } as unknown as Pick<ApiClient, 'get'> & { get: jest.Mock };
}

describe('loadRecountPlan', () => {
  it('reads the plan from its fixed route and passes the signal through', async () => {
    const get = jest.fn().mockResolvedValue(plan);
    const signal = new AbortController().signal;

    await expect(loadRecountPlan({ client: { get }, signal })).resolves.toEqual(plan);
    expect(get).toHaveBeenCalledWith('/api/mobile/recount', mobileRecountPlanSchema, { signal });
  });

  it('parses the exact plan contract, keeping the server order', async () => {
    const client = clientFor(plan);

    await expect(loadRecountPlan({ client })).resolves.toEqual(plan);
    expect(client.get).toHaveBeenCalledWith('/api/mobile/recount', mobileRecountPlanSchema, {
      signal: undefined,
    });
  });

  it.each([
    [
      'an unknown freshness tier',
      { ...plan.rooms[0], freshness: { ...plan.rooms[0]?.freshness, tier: 'ancient' } },
    ],
    ['a room-level extra field', { ...plan.rooms[0], cameraLive: true }],
    [
      'a freshness-level extra field',
      { ...plan.rooms[0], freshness: { ...plan.rooms[0]?.freshness, colour: 'red' } },
    ],
    ['a malformed room id', { ...plan.rooms[0], id: 'closet' }],
    [
      'a last-counted stamp that is not a datetime',
      { ...plan.rooms[1], lastCountedAt: 'yesterday' },
    ],
    ['a negative item count', { ...plan.rooms[1], itemCount: -1 }],
    ['a suggested flag that is not a boolean', { ...plan.rooms[0], suggested: 'yes' }],
  ])('rejects %s instead of guessing', async (_label, room) => {
    await expect(
      loadRecountPlan({ client: clientFor({ ...plan, rooms: [room] }) }),
    ).rejects.toThrow();
  });

  it('rejects a plan-level extra field', async () => {
    await expect(loadRecountPlan({ client: clientFor({ ...plan, total: 2 }) })).rejects.toThrow();
  });
});
