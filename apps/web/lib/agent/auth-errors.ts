import { fail } from '@/lib/api/respond';

/** A valid workspace token whose runtime is too old to use operational routes. */
export class AgentUpdateRequiredError extends Error {
  constructor() {
    super('Update ProcureMate Desktop to the latest version, then restart camera monitoring.');
    this.name = 'AgentUpdateRequiredError';
  }
}

export function agentUpdateRequiredResponse(error: unknown) {
  if (!(error instanceof AgentUpdateRequiredError)) return null;
  // Installed 0.2.3 Helpers relink on 401 and discard queued results on permanent
  // 4xx (including 426). A retryable refusal preserves both until Desktop updates.
  return fail(error.message, 503, 'helper_update_required');
}
