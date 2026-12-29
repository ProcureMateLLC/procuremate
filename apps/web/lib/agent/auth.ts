import { createHash } from 'node:crypto';
import type { NextRequest } from 'next/server';
import { createServiceRoleClient } from '@/lib/supabase/service';
import { REQUEST_ID_HEADER, setRequestScope } from '@/lib/observability/request-id';
import { enterRequestContext } from '@/lib/observability/request-context';
import { cameraAgentServerPolicy } from '@/lib/camera/server-availability';
import { AgentUpdateRequiredError } from './auth-errors';

export interface AuthedAgent {
  agentId: string;
  organizationId: string;
}

export const AGENT_VERSION_HEADER = 'x-procuremate-agent-version';

/** sha256 hex of the raw agent token — only the hash is ever stored/compared. */
export function hashAgentToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Authenticate an agent from its `Authorization: Bearer <token>` header.
 * Looks the token's hash up in `agents`; returns the bound org or null. A paired
 * agent has a non-null organization_id; unpaired agents cannot authenticate.
 *
 * Operational authentication also owns the rollout cut-off. Pairing alone is
 * not enough: a helper can remain paired for months, so checking the minimum
 * version only while issuing a pairing code leaves already-installed obsolete
 * runtimes able to fetch camera configuration and refresh ownership forever.
 * Revoked identities are rejected here for the same reason; otherwise their
 * heartbeat could set the row back to `online` after an administrator revoked
 * it.
 */
export async function authenticateAgent(req: NextRequest): Promise<AuthedAgent | null> {
  // Join this request's telemetry to the id the agent stamped, so an agent-side
  // log line and the API event it produced share a searchable key. The agent
  // sends its existing `agent_request_id` as X-Request-Id (cloud/transport.py).
  //
  // Reaches the 6 token-authenticated agent routes. The two pairing routes
  // (agent/pair/start, agent/pair/poll) do not pass through here — they run
  // before a token exists — and the agent's pairing calls do not go through the
  // `_send` path that attaches the header, so they are correlated by trace only.
  const requestId = req.headers.get(REQUEST_ID_HEADER);
  setRequestScope(requestId);
  // Second sink for the same id: Sentry above, stdout via request-scoped
  // storage here. This is the hop where it earns the most — the agent's own id
  // now appears verbatim on our log lines, so one search spans both sides.
  enterRequestContext(requestId);
  const header = req.headers.get('authorization') ?? '';
  const match = /^Bearer\s+(.+)$/i.exec(header);
  if (!match) return null;
  const tokenHash = hashAgentToken((match[1] ?? '').trim());
  const sb = createServiceRoleClient();
  const { data, error } = await sb
    .from('agents')
    .select('id, organization_id, status, agent_version')
    .eq('token_hash', tokenHash)
    .not('organization_id', 'is', null)
    .maybeSingle();
  // An unavailable auth store is not an invalid credential. Agent clients
  // interpret 401 as identity rejection and rotate back into pairing, so
  // collapsing a database fault to null needlessly de-registers healthy
  // helpers. Let routes translate this into a retryable 503 instead.
  if (error) throw new Error('Agent authentication lookup failed', { cause: error });
  if (!data?.organization_id) return null;
  if (data.status === 'revoked') return null;
  // The running binary presents its version on every request. That matters
  // during in-place migration: Desktop 1.1 starts Helper 0.2 with the existing
  // token, while the database still remembers the last heartbeat from 0.1.x.
  // Falling back to the stored value keeps older supported helpers compatible;
  // a crop-era binary never sent this header and therefore cannot impersonate
  // the new text-only transport by accident.
  const presentedVersion = req.headers.get(AGENT_VERSION_HEADER);
  const effectiveVersion = presentedVersion ?? data.agent_version;
  if (
    cameraAgentServerPolicy.minimumVersion !== null &&
    !cameraAgentServerPolicy.isVersionSupported(effectiveVersion)
  ) {
    throw new AgentUpdateRequiredError();
  }
  return { agentId: data.id, organizationId: data.organization_id };
}
