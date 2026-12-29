import {
  decimalToMinor,
  type InvoiceDocumentDraft,
  type InvoiceDocumentTrust,
} from '@procuremate/shared-types';

/** Exact arithmetic is a consistency check, never completeness or purchasing authority. */
export function reconcileInvoice(doc: InvoiceDocumentDraft): InvoiceDocumentTrust {
  const issues: string[] = [];
  const capture = doc.completeness;
  const incomplete =
    capture.input_truncated ||
    capture.all_lines_visible === false ||
    (capture.page_count !== null &&
      capture.pages_read !== null &&
      capture.pages_read !== capture.page_count) ||
    (capture.declared_line_count !== null && capture.declared_line_count !== doc.lines.length);
  const complete =
    !incomplete &&
    capture.all_lines_visible === true &&
    capture.page_count !== null &&
    capture.pages_read === capture.page_count &&
    (capture.declared_line_count === null || capture.declared_line_count === doc.lines.length);
  const completeness = incomplete ? 'incomplete' : complete ? 'complete' : 'unknown';
  if (completeness !== 'complete') issues.push('Document completeness needs review.');
  let unsupported = doc.unsupported_fields.length > 0 || doc.currency_exponent === null;
  let insufficient = doc.lines.length === 0 || doc.amounts.gross === null;
  let mismatch = false;
  const exponent = doc.currency_exponent;
  const minor = (value: string | null): bigint | null => {
    if (value === null) {
      insufficient = true;
      return null;
    }
    if (exponent === null) return null;
    try {
      return BigInt(decimalToMinor(value, exponent));
    } catch {
      unsupported = true;
      return null;
    }
  };
  const disagree = (message: string) => {
    mismatch = true;
    issues.push(message);
  };
  const adjustmentSum = (entries: InvoiceDocumentDraft['adjustments']): bigint | null => {
    let sum = 0n;
    for (const entry of entries) {
      const value = minor(entry.amount);
      if (value === null) return null;
      sum += value;
    }
    return sum;
  };
  let lineSum: bigint | null = 0n;
  for (const line of doc.lines) {
    const amount = minor(line.amount);
    if (amount === null) lineSum = null;
    else if (lineSum !== null) lineSum += amount;
    if (!line.unit) issues.push(`Line ${line.id}: counting unit is unknown.`);
    if (line.quantity === null || line.unit_price === null) {
      insufficient = true;
      continue;
    }
    if (exponent === null) continue;
    try {
      const expected = multiplyToMinor(line.quantity, line.unit_price, exponent);
      const adjustments = adjustmentSum(line.adjustments);
      if (amount !== null && adjustments !== null && expected + adjustments !== amount) {
        disagree(
          `Line ${line.id} (${line.description}): quantity, price and adjustments do not match its amount.`,
        );
      }
    } catch {
      unsupported = true;
    }
  }
  const subtotal = doc.amounts.subtotal === null ? lineSum : minor(doc.amounts.subtotal);
  if (subtotal !== null && lineSum !== null && subtotal !== lineSum)
    disagree('Line amounts do not match the printed subtotal.');
  const gross = minor(doc.amounts.gross);
  const adjustments = adjustmentSum(doc.adjustments);
  if (
    subtotal !== null &&
    gross !== null &&
    adjustments !== null &&
    subtotal + adjustments !== gross
  ) {
    disagree('Subtotal and document adjustments do not match the gross total.');
  }
  if (doc.amounts.paid_amount !== null && doc.amounts.balance_due !== null) {
    const paid = minor(doc.amounts.paid_amount);
    const balance = minor(doc.amounts.balance_due);
    if (gross !== null && paid !== null && balance !== null && gross - paid !== balance) {
      disagree('Gross total minus prior payments does not match the remaining balance.');
    }
  }
  if (unsupported) issues.push('Unsupported amount, currency or source field needs review.');
  if (insufficient) issues.push('Some quantities or amounts are unknown.');
  return {
    arithmetic: unsupported
      ? 'unsupported'
      : mismatch
        ? 'mismatch'
        : insufficient
          ? 'insufficient'
          : 'balanced',
    completeness,
    product_identity: 'unverified',
    requires_review: true,
    issues,
  };
}

/** Compare source line arithmetic after rounding to its explicit currency unit (ties away from zero).
 * This never replaces a source amount or posts an estimated financial value.
 */
function multiplyToMinor(quantity: string, price: string, exponent: number): bigint {
  const parts = (value: string) => {
    const [whole = '', fraction = ''] = value.split('.');
    return { units: BigInt(whole + fraction), scale: fraction.length };
  };
  const q = parts(quantity);
  const p = parts(price);
  const value = q.units * p.units * 10n ** BigInt(exponent);
  const divisor = 10n ** BigInt(q.scale + p.scale);
  const sign = value < 0n ? -1n : 1n;
  const absolute = value * sign;
  return (absolute / divisor + ((absolute % divisor) * 2n >= divisor ? 1n : 0n)) * sign;
}
