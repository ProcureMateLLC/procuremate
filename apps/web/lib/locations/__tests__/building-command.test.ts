/**
 * The building create/delete seam, shared by POST/DELETE /api/buildings and
 * Argus's add-building / remove-building actions.
 *
 * This file used to be mostly about money: creating a building past the
 * included-location allowance raised a Stripe add-on before the create,
 * reverted it on failure and reconciled afterwards. #740 ("replace building
 * charges with Starter and Pro plans") removed all of that, so what is left to
 * pin is small and worth stating plainly — the RPC runs, the audit row is
 * written, and a refusal from the database is not swallowed.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import type { SessionContext } from '@/lib/auth/session';
import { createBuildingCommand, deleteBuildingCommand } from '../building-command';
import { createBuilding, deleteBuilding } from '@/lib/locations/building-writes';
import { audit } from '@/lib/audit/log';

vi.mock('@/lib/locations/building-writes', () => ({
  createBuilding: vi.fn(),
  deleteBuilding: vi.fn(),
}));
vi.mock('@/lib/audit/log', () => ({ audit: vi.fn() }));

const BUILDING = '11111111-1111-4111-8111-111111111111';
const session = {
  userId: 'user-1',
  organizationId: 'org-1',
  organizationName: 'QA Facility',
  role: 'owner',
} as unknown as SessionContext;
const sb = {} as SupabaseClient<Database>;

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(createBuilding).mockResolvedValue(BUILDING);
  vi.mocked(deleteBuilding).mockResolvedValue(undefined);
});

describe('createBuildingCommand', () => {
  it('creates the building and audits it under the new id', async () => {
    await expect(
      createBuildingCommand(sb, session, { name: 'North Wing', address: '5 Main St' }),
    ).resolves.toBe(BUILDING);

    expect(createBuilding).toHaveBeenCalledWith(sb, 'North Wing', '5 Main St');
    expect(audit).toHaveBeenCalledWith(session, 'building_created', {
      target_type: 'building',
      target_id: BUILDING,
      metadata: { name: 'North Wing' },
    });
  });

  it('treats a missing address as absent rather than passing null through', async () => {
    await createBuildingCommand(sb, session, { name: 'North Wing' });

    expect(createBuilding).toHaveBeenCalledWith(sb, 'North Wing', undefined);
  });

  it('does not audit a create that failed', async () => {
    vi.mocked(createBuilding).mockRejectedValueOnce(new Error('invalid: name already used'));

    await expect(createBuildingCommand(sb, session, { name: 'North Wing' })).rejects.toThrow(
      'invalid: name already used',
    );
    expect(audit).not.toHaveBeenCalled();
  });
});

describe('deleteBuildingCommand', () => {
  it('deletes the building and audits it', async () => {
    await deleteBuildingCommand(sb, session, BUILDING);

    expect(deleteBuilding).toHaveBeenCalledWith(sb, BUILDING);
    expect(audit).toHaveBeenCalledWith(session, 'building_deleted', {
      target_type: 'building',
      target_id: BUILDING,
    });
  });

  it("lets the RPC's refusal through untouched, and audits nothing", async () => {
    // `delete_building` refuses a building that still holds rooms. That refusal
    // is the caller's to relay — the route as a 4xx, Argus as the card's
    // sentence — so it must not be swallowed here.
    vi.mocked(deleteBuilding).mockRejectedValueOnce(new Error('invalid: building still has rooms'));

    await expect(deleteBuildingCommand(sb, session, BUILDING)).rejects.toThrow(
      'invalid: building still has rooms',
    );
    expect(audit).not.toHaveBeenCalled();
  });
});
