import type { SupabaseClient } from '@supabase/supabase-js';
import type { AgentHealthRow } from '@/lib/agent/health';
import { logger } from '@/lib/logger';

// `agent_health` is new in 20261018210000; the client is untyped here until the
// generated types carry it.
type Db = Pick<SupabaseClient, 'from'>;

/**
 * One upsert per heartbeat, keyed by the Helper. Service role only. Returns the
 * failure instead of throwing: the row is diagnostics, and a heartbeat must
 * never fail over it.
 */
export async function recordAgentHealth(
  sb: Db,
  row: AgentHealthRow,
): Promise<{ message: string } | null> {
  try {
    const { error } = await sb.from('agent_health').upsert(row, { onConflict: 'agent_id' });
    return error;
  } catch (error) {
    return { message: error instanceof Error ? error.message : String(error) };
  }
}

export interface AgentRecognitionHealth {
  ready: boolean | null;
  fault: string | null;
  reportedAt: string;
}

/**
 * What each of an org's Helpers last said about reading, by agent id. Any
 * failure reads as "nothing said": the hub then shows what it showed before
 * this table existed, rather than failing a page over diagnostics.
 */
export async function loadAgentRecognitionHealth(
  sb: Db,
  organizationId: string,
  only?: { agentIds: readonly string[]; limit: number; signal: AbortSignal },
): Promise<Map<string, AgentRecognitionHealth>> {
  if (only?.agentIds.length === 0) return new Map();
  try {
    const query = sb
      .from('agent_health')
      .select('agent_id, reported_at, recognition_ready, recognition_fault')
      .eq('organization_id', organizationId);
    const { data, error } = only
      ? await query
          .in('agent_id', [...only.agentIds])
          .limit(only.limit)
          .abortSignal(only.signal)
      : await query;
    if (error) {
      logger.warn('agent health read failed', {
        organization_id: organizationId,
        error: error.message,
      });
      return new Map();
    }
    if (!data) return new Map();
    return new Map(
      (
        data as {
          agent_id: string;
          reported_at: string;
          recognition_ready: boolean | null;
          recognition_fault: string | null;
        }[]
      ).map((row) => [
        row.agent_id,
        { ready: row.recognition_ready, fault: row.recognition_fault, reportedAt: row.reported_at },
      ]),
    );
  } catch (error) {
    logger.warn('agent health read failed', {
      organization_id: organizationId,
      error: error instanceof Error ? error.message : String(error),
    });
    return new Map();
  }
}
