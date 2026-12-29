import type { ProviderOrderState } from '@/lib/ordering/provider';

const TERMINAL = new Set(['order_placed', 'order_failed', 'cancelled', 'cancelled_by_retailer']);
const POLL_MS = 3_000;
// Zinc's current quickstart allows 30–120 s; keep 30 s for polling/network slack.
// https://www.zinc.com/docs/v2/agent-sandbox/quickstart (verified 2026-09-26)
const POLL_BUDGET_MS = 150_000;

export async function settleSandboxOrder(
  providerOrderId: string,
  readOrder: (id: string) => Promise<ProviderOrderState>,
): Promise<{ state: ProviderOrderState; elapsedMs: number; polls: number }> {
  const started = Date.now();
  const deadline = started + POLL_BUDGET_MS;
  let polls = 0;
  while (true) {
    const state = await readOrder(providerOrderId);
    polls++;
    const elapsedMs = Date.now() - started;
    if (TERMINAL.has(state.status)) return { state, elapsedMs, polls };
    const remaining = deadline - Date.now();
    if (remaining <= 0) {
      throw new Error(
        `Zinc sandbox order ${providerOrderId} remained ${state.status} after ${Math.round(elapsedMs / 1000)} s (${polls} reads). ` +
          'The documented settlement window is 30–120 s; exceeding the 150 s polling budget does not identify the cause. See the contract README.',
      );
    }
    await new Promise((resolve) => setTimeout(resolve, Math.min(POLL_MS, remaining)));
  }
}
