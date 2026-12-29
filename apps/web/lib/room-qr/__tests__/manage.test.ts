import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types/database.types';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { audit } from '@/lib/audit/log';
import type { SessionContext } from '@/lib/auth/session';

vi.mock('@/lib/audit/log', () => ({ audit: vi.fn().mockResolvedValue(undefined) }));
beforeEach(() => {
  vi.clearAllMocks();
});

const session: SessionContext = {
  userId: 'user-1',
  email: 'alex@example.com',
  organizationId: 'org-1',
  organizationName: 'QA',
  vertical: 'nursing_home',
  role: 'manager',
};

import { changeRoomQr, ensureRoomQr, loadRoomQr, roomQrRevision } from '../manage';

const original = {
  id: '44444444-4444-4444-8444-444444444444',
  organization_id: 'org-1',
  name: 'Supply',
  qr_token: 'a'.repeat(32) as string | null,
  qr_enabled: true,
  updated_at: '2026-09-03T12:00:00.000Z',
};

/** Executes filters at UPDATE time so concurrent tests exercise the actual CAS. */
function database(seed = original) {
  let row = { ...seed };
  let writes = 0;
  const reads: [string, unknown][][] = [];
  const sb = {
    from: () => {
      const filters: [string, unknown][] = [];
      let patch: Partial<typeof row> | undefined;
      const query = {
        select: () => query,
        update: (values: Partial<typeof row>) => {
          patch = values;
          return query;
        },
        eq: (key: string, value: unknown) => {
          filters.push([key, value]);
          return query;
        },
        is: (key: string, value: unknown) => {
          filters.push([key, value]);
          return query;
        },
        maybeSingle: () => {
          reads.push(filters);
          const matched = filters.every(([key, value]) => row[key as keyof typeof row] === value);
          if (!matched) return Promise.resolve({ data: null, error: null });
          if (patch) {
            writes += 1;
            row = { ...row, ...patch, updated_at: `2026-09-03T12:00:0${writes}.000Z` };
          }
          return Promise.resolve({ data: { ...row }, error: null });
        },
      };
      return query;
    },
  } as unknown as SupabaseClient<Database>;
  return { sb, reads, row: () => row, writes: () => writes };
}

describe('shared room QR management', () => {
  it('reads without creating a token or enabling a code', async () => {
    const db = database({ ...original, qr_token: null, qr_enabled: false });
    expect((await loadRoomQr(db.sb, 'org-1', original.id)).qr_token).toBeNull();
    expect(db.writes()).toBe(0);
  });

  it('creates once under concurrent requests and returns the stored winner to both callers', async () => {
    const db = database({ ...original, qr_token: null });
    const results = await Promise.all([
      ensureRoomQr(db.sb, session, original.id),
      ensureRoomQr(db.sb, session, original.id),
    ]);
    expect(db.writes()).toBe(1);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(audit).toHaveBeenCalledWith(session, 'update', {
      target_type: 'room_qr',
      target_id: original.id,
      metadata: { room_name: 'Supply', operation: 'Created code' },
    });
    expect(results.map((row) => row.qr_token)).toEqual([db.row().qr_token, db.row().qr_token]);
    expect(db.row().qr_token).toMatch(/^[a-f0-9]{32}$/);
    for (const read of db.reads) {
      expect(read).toContainEqual(['organization_id', 'org-1']);
      expect(read).toContainEqual(['id', original.id]);
    }
  });

  it('preserves an existing disabled code when opening or retrying creation', async () => {
    const db = database({ ...original, qr_enabled: false });
    const result = await ensureRoomQr(db.sb, session, original.id);
    expect(result.qr_token).toBe(original.qr_token);
    expect(result.qr_enabled).toBe(false);
    expect(db.writes()).toBe(0);
  });

  it('does not rotate twice when the first response is lost', async () => {
    const db = database();
    const command = { action: 'regenerate' as const, expectedRevision: roomQrRevision(original) };
    const first = await changeRoomQr(db.sb, session, original.id, command);
    await expect(changeRoomQr(db.sb, session, original.id, command)).rejects.toMatchObject({
      status: 409,
      code: 'room_qr_changed',
    });
    expect(db.writes()).toBe(1);
    expect(db.row().qr_token).toBe(first.qr_token);
    expect(audit).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(vi.mocked(audit).mock.calls)).not.toContain(first.qr_token);
  });

  it('lets only one simultaneous regeneration update the observed version', async () => {
    const db = database();
    const command = { action: 'regenerate' as const, expectedRevision: roomQrRevision(original) };
    const results = await Promise.allSettled([
      changeRoomQr(db.sb, session, original.id, command),
      changeRoomQr(db.sb, session, original.id, command),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(db.writes()).toBe(1);
  });

  it('prevents an old disable request from affecting a newly generated code', async () => {
    const db = database();
    await changeRoomQr(db.sb, session, original.id, {
      action: 'regenerate',
      expectedRevision: roomQrRevision(original),
    });
    await expect(
      changeRoomQr(db.sb, session, original.id, {
        action: 'disable',
        expectedRevision: roomQrRevision(original),
      }),
    ).rejects.toMatchObject({ status: 409 });
    expect(db.row().qr_enabled).toBe(true);
    expect(db.writes()).toBe(1);
  });

  it('protects enable/disable from retries that arrive after a later manager action', async () => {
    const db = database();
    const disabled = await changeRoomQr(db.sb, session, original.id, {
      action: 'disable',
      expectedRevision: roomQrRevision(original),
    });
    expect(disabled.qr_enabled).toBe(false);
    const enable = { action: 'enable' as const, expectedRevision: roomQrRevision(disabled) };
    const enabled = await changeRoomQr(db.sb, session, original.id, enable);
    await changeRoomQr(db.sb, session, original.id, {
      action: 'disable',
      expectedRevision: roomQrRevision(enabled),
    });
    await expect(changeRoomQr(db.sb, session, original.id, enable)).rejects.toMatchObject({
      status: 409,
    });
    expect(db.row().qr_enabled).toBe(false);
    expect(db.writes()).toBe(3);
  });

  it('returns not found across organizations', async () => {
    const db = database();
    await expect(
      ensureRoomQr(db.sb, { ...session, organizationId: 'org-2' }, original.id),
    ).rejects.toMatchObject({ status: 404 });
    expect(db.writes()).toBe(0);
  });

  it.each(['Unassigned', 'Receiving'])(
    'refuses to create a code for the reserved %s room',
    async (name) => {
      const db = database({ ...original, name, qr_token: null });
      await expect(ensureRoomQr(db.sb, session, original.id)).rejects.toMatchObject({
        status: 422,
        code: 'reserved_room',
      });
      expect(db.writes()).toBe(0);
      expect(audit).not.toHaveBeenCalled();
    },
  );

  it('still lets a reserved room disable or replace a code it already has', async () => {
    // Receiving rooms could take a code before creation was refused, so a printed
    // or shared code on one must stay revocable.
    const db = database({ ...original, name: 'Receiving' });
    const loaded = await loadRoomQr(db.sb, 'org-1', original.id);
    expect(loaded.qr_token).toBe(original.qr_token);
    expect((await ensureRoomQr(db.sb, session, original.id)).qr_token).toBe(original.qr_token);
    const disabled = await changeRoomQr(db.sb, session, original.id, {
      action: 'disable',
      expectedRevision: roomQrRevision(loaded),
    });
    expect(disabled.qr_enabled).toBe(false);
    const replaced = await changeRoomQr(db.sb, session, original.id, {
      action: 'regenerate',
      expectedRevision: roomQrRevision(disabled),
    });
    expect(replaced.qr_token).not.toBe(original.qr_token);
    expect(db.writes()).toBe(2);
  });
});
