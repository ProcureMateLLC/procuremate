import type { ParkedResultsReading } from '@/lib/agent/loss-counters';

/**
 * One `agent_health` row: what a camera Helper last said about itself on its
 * heartbeat. Current state only: its loss and question counters are logged by the
 * heartbeat route, never stored here. Written by the heartbeat route only; read by the camera hub, which
 * stops calling a camera "Watching" when its Helper says it is not reading.
 */
export interface AgentHealthRow {
  agent_id: string;
  organization_id: string;
  reported_at: string;
  /** `null`: a Helper too old to say. */
  recognition_ready: boolean | null;
  /** The sentence the Helper's Desktop window shows; only while not reading. */
  recognition_fault: string | null;
  parked_results: Record<string, number>;
}

export function buildAgentHealthRow(input: {
  agentId: string;
  organizationId: string;
  reportedAt: string;
  recognitionReady?: boolean;
  recognitionFault?: string;
  parked: ParkedResultsReading;
}): AgentHealthRow {
  const recognitionReady = input.recognitionReady ?? null;
  return {
    agent_id: input.agentId,
    organization_id: input.organizationId,
    reported_at: input.reportedAt,
    recognition_ready: recognitionReady,
    // A reading Helper has nothing to explain; the table refuses the pair.
    recognition_fault: recognitionReady === false ? (input.recognitionFault ?? null) : null,
    parked_results: input.parked.kind === 'counted' ? input.parked.parked : {},
  };
}
