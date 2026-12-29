export const UPSTREAM_QUOTA_MESSAGE =
  'Live store search is temporarily unavailable. Search stores or add a trusted vendor to keep moving.';

export class UpstreamQuotaError extends Error {
  readonly code = 'upstream_quota';

  constructor(options?: { cause?: unknown }) {
    super(UPSTREAM_QUOTA_MESSAGE, options);
    this.name = 'UpstreamQuotaError';
  }
}

export function isUpstreamQuotaError(error: unknown): boolean {
  if (error instanceof UpstreamQuotaError) return true;
  const message = error instanceof Error ? error.message : String(error);
  // Tavily has said "plan usage limit", "pay-as-you-go usage limit" and, in
  // Production on 2026-10-21, "your plan's set usage limit".
  return /(?:plan|pay-as-you-go)(?:['’]s)?\s+(?:set\s+)?usage\s+limit|usage\s+limit\s+(?:reached|exceeded)/i.test(
    message,
  );
}

export function asUpstreamQuotaError(error: unknown): UpstreamQuotaError {
  return error instanceof UpstreamQuotaError ? error : new UpstreamQuotaError({ cause: error });
}
