// Discovery waits ten minutes before another computer may take ownership.
// Setup must use the same window so it never promises an unavailable transfer.
const OWNER_HEARTBEAT_WINDOW_MS = 10 * 60_000;

export function isCameraOwnerOnline(
  owner: { status: string; last_heartbeat_at: string | null } | null,
  now = Date.now(),
): boolean {
  if (!owner || owner.status === 'revoked' || !owner.last_heartbeat_at) return false;
  const heartbeatAt = Date.parse(owner.last_heartbeat_at);
  return Number.isFinite(heartbeatAt) && now - heartbeatAt <= OWNER_HEARTBEAT_WINDOW_MS;
}
