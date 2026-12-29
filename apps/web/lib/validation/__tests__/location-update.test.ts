import { describe, expect, it } from 'vitest';
import { locationUpdateSchema } from '../schemas';

const ID = '11111111-1111-4111-8111-111111111111';

describe('locationUpdateSchema', () => {
  it.each(['camera_id', 'detach_camera_id'])('rejects the retired %s room-write field', (field) => {
    expect(locationUpdateSchema.safeParse({ [field]: ID }).success).toBe(false);
    expect(locationUpdateSchema.safeParse({ name: 'Storage', [field]: ID }).success).toBe(false);
  });

  it.each([{ name: 'Storage' }, { building_id: ID }, { name: 'Storage', building_id: ID }])(
    'keeps the room-detail rename and building payloads: %j',
    (body) => {
      expect(locationUpdateSchema.parse(body)).toEqual(body);
    },
  );

  it('refuses an empty update', () => {
    expect(locationUpdateSchema.safeParse({}).success).toBe(false);
  });
});
