/** Shared readiness shape; safe for pure models and client-side type consumers. */
export interface HostedInferenceAnswer {
  enabled: boolean;
  reason: 'not_configured' | 'workspace_not_authorized' | null;
}
