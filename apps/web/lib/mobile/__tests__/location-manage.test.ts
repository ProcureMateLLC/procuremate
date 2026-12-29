import { describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { manageMobileLocation } from '../location-manage';

const locationId = 'c4ac08ba-2af3-4361-9b6a-c86c754ed1b7';
const clientWith = (rpc: ReturnType<typeof vi.fn>) =>
  ({ rpc }) as unknown as SupabaseClient<Database>;

describe('mobile location commands', () => {
  it('creates a building through one atomic RPC and returns its durable receipt', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: { id: locationId, input: {} }, error: null });
    await expect(
      manageMobileLocation(
        clientWith(rpc),
        { action: 'create_building', name: 'North', address: '123 Main' },
        'request-1',
      ),
    ).resolves.toEqual({ id: locationId });
    expect(rpc).toHaveBeenCalledTimes(1);
    expect(rpc).toHaveBeenCalledWith('create_mobile_location', {
      p_command: 'building_create',
      p_name: 'North',
      p_address: '123 Main',
      p_request_id: 'request-1',
    });
  });
  it('sends the room building and stable retry identity in the same transaction', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: { id: locationId }, error: null });
    await manageMobileLocation(
      clientWith(rpc),
      { action: 'create_room', name: 'Supply room', buildingId: locationId },
      'retry-key',
    );
    expect(rpc).toHaveBeenCalledExactlyOnceWith('create_mobile_location', {
      p_command: 'room_create',
      p_name: 'Supply room',
      p_building_id: locationId,
      p_request_id: 'retry-key',
    });
  });
  it('refuses an unkeyed creation before calling the database', async () => {
    const rpc = vi.fn();
    await expect(
      manageMobileLocation(clientWith(rpc), { action: 'create_building', name: 'North' }, null),
    ).rejects.toThrow('request id');
    expect(rpc).not.toHaveBeenCalled();
  });
  it('surfaces transaction failures without issuing another create', async () => {
    const rpc = vi.fn().mockResolvedValue({
      data: null,
      error: { message: 'conflict: this request already created a different location' },
    });
    await expect(
      manageMobileLocation(
        clientWith(rpc),
        { action: 'create_building', name: 'North' },
        'retry-key',
      ),
    ).rejects.toThrow('different location');
    expect(rpc).toHaveBeenCalledTimes(1);
  });
  it('retains the existing rename writer for changes to an existing building', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: null, error: null });
    await expect(
      manageMobileLocation(
        clientWith(rpc),
        { action: 'rename_building', id: locationId, name: 'South' },
        null,
      ),
    ).resolves.toEqual({ id: locationId });
    expect(rpc).toHaveBeenCalledExactlyOnceWith('rename_building', {
      p_id: locationId,
      p_name: 'South',
    });
  });
});
