// Pure line-shaping for the receiving check-in flow. Turns the three delivery
// sources (order lines, free-text/OCR extraction, hand-picked items) into one
// normalized DeliveryLine[] the shared stocking engine (stock-delivery-load)
// consumes. Supabase-free so the shaping is unit-tested directly.

export type DeliveryLine =
  | {
      mode: 'existing';
      recommendation_id?: string;
      inventory_item_id: string;
      quantity: number;
      unit_price?: number | null;
    }
  | {
      mode: 'new';
      recommendation_id?: string;
      canonical_item_id?: string | null;
      display_name: string;
      zone_id?: string | null;
      quantity: number;
      unit_price?: number | null;
    };

export function normalizeDeliveryLines(lines: DeliveryLine[]): DeliveryLine[] {
  const existing = new Map<string, DeliveryLine & { mode: 'existing' }>();
  const out: DeliveryLine[] = [];
  for (const line of lines) {
    const qty = Math.trunc(line.quantity);
    if (!Number.isFinite(qty) || qty <= 0) continue;
    if (line.mode === 'existing') {
      const key = `${line.inventory_item_id}\u0000${line.recommendation_id ?? ''}`;
      const prev = existing.get(key);
      if (prev) {
        prev.quantity += qty;
        if (prev.unit_price == null && line.unit_price != null) prev.unit_price = line.unit_price;
        continue;
      }
      const rec = {
        mode: 'existing' as const,
        ...(line.recommendation_id ? { recommendation_id: line.recommendation_id } : {}),
        inventory_item_id: line.inventory_item_id,
        quantity: qty,
        unit_price: line.unit_price ?? null,
      };
      existing.set(key, rec);
      out.push(rec);
    } else {
      const name = line.display_name.trim();
      if (!name) continue;
      out.push({
        mode: 'new',
        ...(line.recommendation_id ? { recommendation_id: line.recommendation_id } : {}),
        display_name: name,
        quantity: qty,
        unit_price: line.unit_price ?? null,
        canonical_item_id: line.canonical_item_id ?? null,
        zone_id: line.zone_id ?? null,
      });
    }
  }
  return out;
}

export function extractionToDeliveryLines(
  lines: { description: string; quantity: number; unit_price: number | null }[],
): DeliveryLine[] {
  return normalizeDeliveryLines(
    lines.map((l) => ({
      mode: 'new' as const,
      display_name: typeof l.description === 'string' ? l.description : '',
      quantity: typeof l.quantity === 'number' ? l.quantity : Number(l.quantity),
      unit_price: typeof l.unit_price === 'number' ? l.unit_price : null,
    })),
  );
}
