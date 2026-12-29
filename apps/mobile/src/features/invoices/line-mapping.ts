import type { MobileInvoiceApproveLine, MobileInvoiceDetailLine } from '@procuremate/shared-types';

/**
 * What one extracted invoice line has been pointed at, on the phone.
 *
 * `matched` is what the server's strict matcher already resolved; `existing` is
 * what the person picked (or created) when it could not. `unstockable` is a
 * line ProcureMate will never add to stock — a count it cannot act on — and it
 * is a fact about the line, not a decision left open.
 */
export type LineMapping =
  | { kind: 'matched'; canonicalItemId: string }
  | { kind: 'existing'; inventoryItemId: string; productName: string }
  | { kind: 'unstockable' }
  | { kind: 'unmatched' };

/** Only a positive whole number is a count stock can be moved by. */
function isStockable(quantity: number): boolean {
  return Number.isInteger(quantity) && quantity > 0;
}

export function initialMappings(lines: readonly MobileInvoiceDetailLine[]): LineMapping[] {
  return lines.map((line) => {
    if (!isStockable(line.quantity)) return { kind: 'unstockable' };
    // A matched flag with no canonical behind it cannot be turned into a body
    // line, so it is still a line that needs a product.
    if (line.matched && line.canonicalItemId !== null) {
      return { kind: 'matched', canonicalItemId: line.canonicalItemId };
    }
    return { kind: 'unmatched' };
  });
}

export function unmatchedCount(mappings: readonly LineMapping[]): number {
  return mappings.filter((mapping) => mapping.kind === 'unmatched').length;
}

/** Approval is all-or-nothing, so every line must be decided and one must count. */
export function canApprove(mappings: readonly LineMapping[]): boolean {
  return (
    unmatchedCount(mappings) === 0 && mappings.some((mapping) => mapping.kind !== 'unstockable')
  );
}

export function approveLines(
  lines: readonly MobileInvoiceDetailLine[],
  mappings: readonly LineMapping[],
): MobileInvoiceApproveLine[] {
  const body: MobileInvoiceApproveLine[] = [];
  lines.forEach((line, index) => {
    const mapping = mappings[index];
    if (mapping === undefined) return;
    if (mapping.kind === 'matched') {
      body.push({
        mode: 'new',
        display_name: line.description,
        canonical_item_id: mapping.canonicalItemId,
        quantity: line.quantity,
        unit_price: line.unitPrice,
      });
    }
    if (mapping.kind === 'existing') {
      body.push({
        mode: 'existing',
        inventory_item_id: mapping.inventoryItemId,
        quantity: line.quantity,
        unit_price: line.unitPrice,
      });
    }
  });
  return body;
}
