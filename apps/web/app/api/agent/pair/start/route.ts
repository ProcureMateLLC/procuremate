import { type NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { ok, fail, fromError, failInternal } from '@/lib/api/respond';
import { checkRateLimit, getClientIp, rateLimiters } from '@/lib/rate-limit';
import { pairStartSchema } from '@/lib/agent/schemas';
import { cameraAgentServerPolicy } from '@/lib/camera/server-availability';
import { readBoundedJson } from '@/lib/api/read-bounded-body';

export const dynamic = 'force-dynamic';

const EXPIRY_MS = 15 * 60 * 1000;
const MAX_PAIR_START_BODY_BYTES = 4 * 1024;
const PAIRING_SELECT = 'id, organization_id, pairing_expires_at, status' as const;

interface PairingRow {
  id: string;
  organization_id: string | null;
  pairing_expires_at: string | null;
  status: string;
}

/**
 * Begin (or resume) a pairing attempt for an unpaired Helper (PM-481).
 *
 * There is no pairing code any more. The Helper receives its fresh `agent_id`
 * — an unguessable UUID with a 15-minute claim window — and opens the admin's
 * browser at `/camera/connect?pair=<agent_id>`; the signed-in claim rides that
 * redirect. Nothing is shown on any screen and nothing is typed. An expired
 * window is re-armed by calling this again (the Helper's "get a fresh link").
 */
function activePairingResponse(row: PairingRow, now: number) {
  if (row.organization_id !== null) {
    return fail('This agent is already registered', 409, 'already_registered');
  }
  const expiresAt = row.pairing_expires_at;
  if (row.status === 'unpaired' && expiresAt && Date.parse(expiresAt) > now) {
    return ok({ agent_id: row.id, expires_at: expiresAt });
  }
  return null;
}

async function refreshActivePairing(
  sb: ReturnType<typeof createServiceRoleClient>,
  row: PairingRow,
  tokenHash: string,
) {
  if (row.organization_id !== null) {
    return fail('This agent is already registered', 409, 'already_registered');
  }
  if (row.status !== 'unpaired') {
    return fail('Pairing state changed; please retry', 409, 'pairing_conflict');
  }

  const expiresAt = new Date(Date.now() + EXPIRY_MS).toISOString();
  const updateBase = sb
    .from('agents')
    .update({
      status: 'unpaired',
      pairing_code: null,
      pairing_expires_at: expiresAt,
    })
    .eq('id', row.id)
    .eq('token_hash', tokenHash)
    .eq('status', 'unpaired')
    .is('organization_id', null);
  const expiryQuery = row.pairing_expires_at
    ? updateBase.eq('pairing_expires_at', row.pairing_expires_at)
    : updateBase.is('pairing_expires_at', null);
  const { data, error } = await expiryQuery.select('id').maybeSingle();

  if (error) return failInternal(error);
  if (data) {
    return ok({ agent_id: row.id, expires_at: expiresAt });
  }

  const { data: winner, error: winnerError } = await sb
    .from('agents')
    .select(PAIRING_SELECT)
    .eq('id', row.id)
    .maybeSingle();
  if (winnerError) return failInternal(winnerError);
  if (winner?.organization_id !== null && winner?.organization_id !== undefined) {
    return fail('This agent is already registered', 409, 'already_registered');
  }
  return fail('Pairing state changed; please retry', 409, 'pairing_conflict');
}

export async function POST(req: NextRequest) {
  if (!cameraAgentServerPolicy.pairingEnabled) {
    return fail('Camera runtime pairing is not available', 503, 'feature_disabled');
  }
  // Key on the trusted-edge IP (getClientIp), NOT the raw left-most
  // x-forwarded-for — the client controls that header, so keying on it lets an
  // attacker rotate it to farm unlimited pairing attempts or pin a victim's IP.
  const limited = await checkRateLimit(rateLimiters.auth, `pair-start:${getClientIp(req)}`);
  if (limited) return limited;
  try {
    const body = pairStartSchema.parse(await readBoundedJson(req, MAX_PAIR_START_BODY_BYTES));
    if (!cameraAgentServerPolicy.isVersionSupported(body.agent_version)) {
      return fail('This camera runtime must be updated before pairing', 426, 'update_required');
    }
    const sb = createServiceRoleClient();
    const now = Date.now();
    const { data: current, error: currentError } = await sb
      .from('agents')
      .select(PAIRING_SELECT)
      .eq('token_hash', body.token_hash)
      .maybeSingle();
    if (currentError) return failInternal(currentError);
    if (current) {
      if (body.refresh) {
        return refreshActivePairing(sb, current, body.token_hash);
      }
      const response = activePairingResponse(current, now);
      if (response) return response;

      // A stale, unclaimed attempt no longer owns the token hash. Mark it
      // terminal first so it can be cleaned up independently, then allocate a
      // fresh attempt. The full predicate is a compare-and-set: a concurrent
      // request cannot retire a row that was claimed or renewed in the interim.
      const terminalBase = sb
        .from('agents')
        .update({
          status: 'expired',
          token_hash: null,
          pairing_code: null,
          pairing_expires_at: null,
        })
        .eq('id', current.id)
        .eq('token_hash', body.token_hash)
        .eq('status', 'unpaired')
        .is('organization_id', null);
      const terminalQuery = current.pairing_expires_at
        ? terminalBase.eq('pairing_expires_at', current.pairing_expires_at)
        : terminalBase.is('pairing_expires_at', null);
      const { data: expired, error: expireError } = await terminalQuery.select('id').maybeSingle();
      if (expireError) return failInternal(expireError);
      if (!expired) {
        const { data: competing, error: competingError } = await sb
          .from('agents')
          .select(PAIRING_SELECT)
          .eq('token_hash', body.token_hash)
          .maybeSingle();
        if (competingError) return failInternal(competingError);
        if (competing) {
          const response = activePairingResponse(competing, Date.now());
          if (response) return response;
        }
        return fail('Pairing state changed; please retry', 409, 'pairing_conflict');
      }
    }

    const expiresAt = new Date(Date.now() + EXPIRY_MS).toISOString();
    const { data, error } = await sb
      .from('agents')
      .insert({
        token_hash: body.token_hash,
        agent_version: body.agent_version ?? null,
        status: 'unpaired',
        pairing_code: null,
        pairing_expires_at: expiresAt,
        organization_id: null, // unpaired until a signed-in admin claims the id
      })
      .select('id')
      .single();
    if (!error && data) {
      return ok({ agent_id: data.id, expires_at: expiresAt });
    }
    if (error?.code === '23505') {
      // A simultaneous start can win the token-hash insert after our initial
      // read. Return that winner if it is reusable, just like a normal retry.
      const { data: competing, error: competingError } = await sb
        .from('agents')
        .select(PAIRING_SELECT)
        .eq('token_hash', body.token_hash)
        .maybeSingle();
      if (competingError) return failInternal(competingError);
      if (competing) {
        const response = activePairingResponse(competing, Date.now());
        if (response) return response;
      }
      return fail('Pairing state changed; please retry', 409, 'pairing_conflict');
    }
    if (error) return failInternal(error);
    return fail('Pairing could not be started, please retry', 503, 'pairing_unavailable');
  } catch (e) {
    return fromError(e);
  }
}
