/**
 * "Mark seller verified": clears a seller's "verify before ordering" flag, the
 * flag the ordering rail refuses (409 `vendor_unverified`), through the vendor
 * route the vendors settings page uses (`PATCH /api/vendors/[id]`, which checks
 * the `vendor.manage` capability). One helper for every place that offers the
 * tap: the buy-at-store card, its cart line, and the checkout refusal.
 */

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * The seller ids a tap can verify, once each: real vendor rows only. A price
 * row with no vendor carries a synthetic `v:<product>` id (`loadShopExtras`),
 * and a catalogue line whose price could not be saved carries ''.
 */
export function verifiableVendorIds(ids: readonly (string | null | undefined)[]): string[] {
  return [...new Set(ids.filter((id): id is string => typeof id === 'string' && UUID.test(id)))];
}

export async function verifySellers(
  vendorIds: readonly string[],
): Promise<{ ok: true } | { ok: false; message: string }> {
  try {
    for (const id of vendorIds) {
      const res = await fetch(`/api/vendors/${id}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ verify_before_ordering: false }),
      });
      if (!res.ok) {
        const json = (await res.json().catch(() => ({}))) as { error?: { message?: string } };
        return { ok: false, message: json.error?.message ?? 'Couldn’t verify the seller.' };
      }
    }
    return { ok: true };
  } catch {
    return { ok: false, message: 'Couldn’t reach ProcureMate to verify the seller.' };
  }
}
