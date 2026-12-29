/**
 * The one client-side call that executes an internal move.
 *
 * Both surfaces that offer a one-click rebalance — the Buy board's Move tab and
 * the Inventory attention list — post the SAME transfer to the same endpoint.
 * Keeping the request here means the two can never drift into two subtly
 * different moves ("one reorder rule, one verdict source").
 *
 * Contract: a refused move (not enough on hand, gone, locked workspace) comes
 * back as `{ ok: false, message }` for the caller to show — including a reply
 * whose body will not parse, which is a refusal we cannot quote rather than a
 * failure to reach the server.
 *
 * The one thing this function throws is `TransferNetworkError`, raised when the
 * `fetch` itself rejects: the request never reached the server, so the user is
 * told to check their connection and NOTHING goes to Sentry (Safari phrases a
 * dropped connection as "TypeError: Load failed", which is unactionable noise —
 * PROCUREMATE-WEB-12 / PM-455).
 *
 * That narrow throw is what lets a caller keep the distinction. Both surfaces
 * wrap this call in a try that also covers their own follow-up work, and
 * anything from there — a changed shape, a bug in `router.refresh()` — is not a
 * `TransferNetworkError`, so it still reports. Keep the try around the fetch
 * only, or that split collapses.
 */
export interface TransferRequest {
  /** inventory_items.id of the GIVING room's record — the row being debited. */
  fromItemId: string;
  toRoomId: string;
  quantity: number;
}

export type TransferOutcome = { ok: true } | { ok: false; message: string };

/** The request never reached the server — a connection problem, not an app bug. */
export class TransferNetworkError extends Error {
  constructor(cause: unknown) {
    super('Transfer request never reached the server');
    this.name = 'TransferNetworkError';
    this.cause = cause;
  }
}

export async function requestTransfer(req: TransferRequest): Promise<TransferOutcome> {
  let res: Response;
  try {
    res = await fetch(`/api/inventory/${req.fromItemId}/transfer`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ to_location_id: req.toRoomId, quantity: req.quantity }),
    });
  } catch (err) {
    throw new TransferNetworkError(err);
  }
  const json = (await res.json().catch(() => null)) as {
    ok?: boolean;
    error?: { message: string };
  } | null;
  if (!res.ok || !json?.ok) {
    return { ok: false, message: json?.error?.message ?? 'Could not move — please try again' };
  }
  return { ok: true };
}
