/** Restock C03 v1. Wire values are decimal strings, never floating-point money. */
export interface ExactMoneyV1 {
  amountMinor: string;
  currency: string;
  exponent: number;
}

export interface VerifiedUnitConversionV1 {
  fromUnit: string;
  toUnit: string;
  numerator: string;
  denominator: string;
  evidenceId: string;
}

export const MINOR_PATTERN = /^(?:0|-?[1-9]\d{0,37})$/;
export const QUANTITY_PATTERN = /^(?:0|[1-9]\d*)(?:\.\d*[1-9])?$/;

export function assertMinor(value: string): bigint {
  if (!MINOR_PATTERN.test(value)) throw new Error('Expected an exact integer of at most 38 digits');
  return BigInt(value);
}

function boundedMinor(value: bigint): string {
  const text = value.toString();
  assertMinor(text);
  return text;
}

function assertExponent(exponent: number): void {
  if (!Number.isInteger(exponent) || exponent < 0 || exponent > 18) {
    throw new Error('Unsupported currency exponent');
  }
}

function decimalParts(value: string): { units: bigint; scale: number } {
  if (!QUANTITY_PATTERN.test(value) || value.replace('.', '').length > 38) {
    throw new Error('Expected a canonical exact nonnegative decimal');
  }
  const [whole, fraction = ''] = value.split('.');
  if (fraction.length > 18) throw new Error('Unsupported decimal precision');
  return { units: BigInt(`${whole}${fraction}`), scale: fraction.length };
}

export function assertQuantity(value: string): string {
  decimalParts(value);
  return value;
}

/** Refuse rounding; extraction must surface unsupported precision for review. */
export function decimalToMinor(value: string, exponent: number): string {
  assertExponent(exponent);
  if (!/^-?(?:0|[1-9]\d*)(?:\.\d+)?$/.test(value)) throw new Error('Invalid decimal amount');
  const negative = value.startsWith('-');
  const [whole, fraction = ''] = (negative ? value.slice(1) : value).split('.');
  if (fraction.length > exponent && /[1-9]/.test(fraction.slice(exponent))) {
    throw new Error('Amount cannot be represented in this currency precision');
  }
  const digits = `${whole}${fraction.slice(0, exponent).padEnd(exponent, '0')}`;
  return boundedMinor(BigInt(digits) * (negative ? -1n : 1n));
}

export function assertMoney(money: ExactMoneyV1): ExactMoneyV1 {
  assertMinor(money.amountMinor);
  assertExponent(money.exponent);
  if (!/^[A-Z]{3}$/.test(money.currency)) throw new Error('Explicit currency code required');
  return money;
}

export function sumMoney(values: readonly ExactMoneyV1[]): ExactMoneyV1 {
  const first = values[0];
  if (!first) throw new Error('No currency or amount is known');
  let amount = 0n;
  for (const value of values) {
    assertMoney(value);
    if (value.currency !== first.currency || value.exponent !== first.exponent) {
      throw new Error('Currency conversion or conflicting precision is not supported');
    }
    amount += BigInt(value.amountMinor);
  }
  return { ...first, amountMinor: boundedMinor(amount) };
}

/** Largest remainder; code-unit line ID ordering makes ties independent of locale/input order. */
export function allocateMinor(
  amountMinor: string,
  weights: readonly { id: string; weight: string }[],
): Record<string, string> {
  const amount = assertMinor(amountMinor);
  const sign = amount < 0n ? -1n : 1n;
  const absolute = amount * sign;
  const ids = new Set(weights.map((entry) => entry.id));
  if (!weights.length || ids.size !== weights.length || ids.has('')) {
    throw new Error('Unique nonempty allocation IDs required');
  }
  const parsed = weights.map((entry) => ({ ...entry, ...decimalParts(entry.weight) }));
  const scale = Math.max(...parsed.map((entry) => entry.scale));
  const normalized = parsed.map((entry) => ({
    id: entry.id,
    units: entry.units * 10n ** BigInt(scale - entry.scale),
  }));
  const total = normalized.reduce((sum, entry) => sum + entry.units, 0n);
  if (total === 0n) throw new Error('Allocation weights are unknown or zero');
  const shares = normalized.map((entry) => ({
    id: entry.id,
    units: (absolute * entry.units) / total,
    remainder: (absolute * entry.units) % total,
  }));
  shares.sort((a, b) =>
    a.remainder === b.remainder
      ? a.id < b.id
        ? -1
        : a.id > b.id
          ? 1
          : 0
      : a.remainder > b.remainder
        ? -1
        : 1,
  );
  const remaining = absolute - shares.reduce((sum, entry) => sum + entry.units, 0n);
  for (let i = 0; i < Number(remaining); i += 1) shares[i]!.units += 1n;
  return Object.fromEntries(shares.map((entry) => [entry.id, boundedMinor(entry.units * sign)]));
}

export function convertQuantity(
  quantity: string | null,
  fromUnit: string,
  toUnit: string,
  conversion: VerifiedUnitConversionV1 | null,
): string | null {
  if (quantity === null) return null;
  const { units, scale } = decimalParts(quantity);
  if (
    !conversion ||
    !conversion.evidenceId.trim() ||
    !fromUnit.trim() ||
    !toUnit.trim() ||
    conversion.fromUnit !== fromUnit ||
    conversion.toUnit !== toUnit
  ) {
    throw new Error('Verified conversion for these exact units is required');
  }
  const numerator = assertMinor(conversion.numerator);
  const denominator = assertMinor(conversion.denominator);
  if (numerator <= 0n || denominator <= 0n) throw new Error('Positive conversion ratio required');
  let dividend = units * numerator;
  const divisor = denominator * 10n ** BigInt(scale);
  let resultScale = 0;
  while (dividend % divisor !== 0n && resultScale < 18) {
    dividend *= 10n;
    resultScale += 1;
  }
  if (dividend % divisor !== 0n) throw new Error('Conversion has unsupported recurring precision');
  const digits = (dividend / divisor).toString().padStart(resultScale + 1, '0');
  const result =
    resultScale === 0
      ? digits
      : `${digits.slice(0, -resultScale)}.${digits.slice(-resultScale)}`
          .replace(/0+$/, '')
          .replace(/\.$/, '');
  return assertQuantity(result);
}
