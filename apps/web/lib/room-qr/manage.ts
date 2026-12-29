import { createHash, randomUUID } from 'node:crypto';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database, Tables } from '@procuremate/shared-types/database.types';
import { z } from 'zod';
import { audit } from '@/lib/audit/log';
import type { SessionContext } from '@/lib/auth/session';
import { reservedRoomKind } from '@/lib/locations/reserved';

const ROOM_QR_FIELDS = 'id, name, qr_token, qr_enabled, updated_at';
export type RoomQrRecord = Pick<
  Tables<'rooms'>,
  'id' | 'name' | 'qr_token' | 'qr_enabled' | 'updated_at'
>;

export const roomQrUpdateSchema = z
  .object({
    action: z.enum(['regenerate', 'disable', 'enable']),
    expectedRevision: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

export class RoomQrError extends Error {
  constructor(
    message: string,
    readonly status: 404 | 409 | 422,
    readonly code: string,
  ) {
    super(message);
    this.name = 'RoomQrError';
  }
}

/** An opaque revision covers token/state as well as time, including rapid toggles. */
export function roomQrRevision(room: RoomQrRecord): string {
  return createHash('sha256')
    .update(JSON.stringify([room.id, room.updated_at, room.name, room.qr_token, room.qr_enabled]))
    .digest('hex');
}

export function roomQrUrl(origin: string, token: string): string {
  return new URL(`/r/${token}`, origin).toString();
}

export async function loadRoomQr(
  sb: SupabaseClient<Database>,
  organizationId: string,
  roomId: string,
): Promise<RoomQrRecord> {
  const { data, error } = await sb
    .from('rooms')
    .select(ROOM_QR_FIELDS)
    .eq('organization_id', organizationId)
    .eq('id', roomId)
    .maybeSingle();
  if (error) throw new Error('The room QR code could not be loaded', { cause: error });
  if (!data) throw new RoomQrError('Room not found', 404, 'not_found');
  return data;
}

export async function ensureRoomQr(
  sb: SupabaseClient<Database>,
  session: SessionContext,
  roomId: string,
): Promise<RoomQrRecord> {
  const { organizationId } = session;
  const room = await loadRoomQr(sb, organizationId, roomId);
  if (room.qr_token !== null) return room;
  // Reserved rooms (Unassigned, Receiving) never get a new code. The check sits
  // on creation only: Receiving could take a code before this seam existed, and a
  // printed or shared code on one must stay disable-able and replaceable.
  if (reservedRoomKind(room.name) !== null)
    throw new RoomQrError('Choose a stocked room for a QR code', 422, 'reserved_room');
  const created = await saveRoomQr(sb, organizationId, room, {
    qr_token: newToken(),
    qr_enabled: true,
  });
  if (created !== null) {
    await recordChange(session, created, 'Created code');
    return created;
  }
  // Another creator may have won while this request was in flight. Return the
  // stored winner, never the token this request merely attempted to write.
  const current = await loadRoomQr(sb, organizationId, roomId);
  if (current.qr_token !== null) return current;
  throw changedError();
}

export async function changeRoomQr(
  sb: SupabaseClient<Database>,
  session: SessionContext,
  roomId: string,
  command: z.infer<typeof roomQrUpdateSchema>,
): Promise<RoomQrRecord> {
  const { organizationId } = session;
  const room = await loadRoomQr(sb, organizationId, roomId);
  if (roomQrRevision(room) !== command.expectedRevision) throw changedError();
  if (room.qr_token === null)
    throw new RoomQrError('Create this room’s code first', 409, 'room_qr_missing');
  const patch =
    command.action === 'regenerate'
      ? { qr_token: newToken(), qr_enabled: true }
      : { qr_enabled: command.action === 'enable' };
  if (command.action !== 'regenerate' && room.qr_enabled === patch.qr_enabled) return room;
  const updated = await saveRoomQr(sb, organizationId, room, patch);
  if (updated === null) throw changedError();
  await recordChange(
    session,
    updated,
    {
      regenerate: 'Replaced code',
      disable: 'Disabled code',
      enable: 'Enabled code',
    }[command.action],
  );
  return updated;
}

async function recordChange(session: SessionContext, room: RoomQrRecord, operation: string) {
  // Use the existing generic update action. Tokens and guest URLs never enter
  // audit metadata; record only the winning transition, not an idempotent read.
  await audit(session, 'update', {
    target_type: 'room_qr',
    target_id: room.id,
    metadata: { room_name: room.name, operation },
  });
}

async function saveRoomQr(
  sb: SupabaseClient<Database>,
  organizationId: string,
  observed: RoomQrRecord,
  patch: { qr_token?: string; qr_enabled: boolean },
): Promise<RoomQrRecord | null> {
  // The version check belongs in the UPDATE too. A preceding read alone lets
  // two simultaneous retries both rotate a token. RLS still enforces manager + org.
  let query = sb
    .from('rooms')
    .update(patch)
    .eq('organization_id', organizationId)
    .eq('id', observed.id)
    .eq('updated_at', observed.updated_at)
    .eq('name', observed.name)
    .eq('qr_enabled', observed.qr_enabled);
  query =
    observed.qr_token === null
      ? query.is('qr_token', null)
      : query.eq('qr_token', observed.qr_token);
  const { data, error } = await query.select(ROOM_QR_FIELDS).maybeSingle();
  if (error) throw new Error('The room QR code could not be updated', { cause: error });
  return data;
}

function newToken(): string {
  return randomUUID().replaceAll('-', '');
}
function changedError(): RoomQrError {
  return new RoomQrError(
    'This room or its QR code changed. Refresh the code before trying again.',
    409,
    'room_qr_changed',
  );
}
