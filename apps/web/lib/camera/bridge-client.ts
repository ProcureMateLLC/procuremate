/** Fixed loopback URLs served by the on-site Camera Helper. */
const BRIDGE_PORT = 47615;
const BRIDGE_BASE = `http://127.0.0.1:${BRIDGE_PORT}`;

/**
 * These URLs are navigation targets only. Production ProcureMate JavaScript must
 * never fetch them: public-to-loopback background requests are gated differently
 * across browsers and can make a healthy Helper appear unavailable.
 */
export const BRIDGE_SETUP_URL = `${BRIDGE_BASE}/setup`;

/**
 * Helpers before v0.1.20 redirect `/setup` back to the cloud page. Browsers
 * preserve this fragment across that redirect, letting the cloud replace the
 * otherwise invisible loop with an update action. Current Helpers consume and
 * clear the harmless marker when their local setup app loads.
 */
export const BRIDGE_SETUP_LAUNCH_HASH = '#procuremate-cloud-launch';
export const BRIDGE_SETUP_LAUNCH_URL = `${BRIDGE_SETUP_URL}${BRIDGE_SETUP_LAUNCH_HASH}`;

/**
 * The helper's local before/after evidence page for one camera event (PM-475).
 * A navigation target like the setup URL: the pictures live only on the
 * facility machine, so this resolves nowhere else — callers say so in copy.
 */
export function bridgeEvidenceUrl(agentRequestId: string): string {
  return `${BRIDGE_BASE}/evidence/${encodeURIComponent(agentRequestId)}`;
}
