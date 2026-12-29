import { describe, expect, it } from 'vitest';
import {
  allocateMinor,
  convertQuantity,
  decimalToMinor,
  sumMoney,
} from '@procuremate/shared-types';

describe('exact purchase money and units', () => {
  it('keeps amounts above the JS safe integer limit and currency precision exact', () => {
    expect(decimalToMinor('9007199254740993.01', 2)).toBe('900719925474099301');
    expect(decimalToMinor('-12.345', 3)).toBe('-12345');
    expect(decimalToMinor('123', 0)).toBe('123');
    expect(() => decimalToMinor('1.001', 2)).toThrow();
    expect(() => decimalToMinor('1e6', 2)).toThrow();
    expect(() => decimalToMinor('9'.repeat(39), 0)).toThrow();
  });

  it('sums linked credits without FX or exponent guesses', () => {
    expect(
      sumMoney([
        { amountMinor: '10000', currency: 'USD', exponent: 2 },
        { amountMinor: '-2000', currency: 'USD', exponent: 2 },
      ]),
    ).toEqual({ amountMinor: '8000', currency: 'USD', exponent: 2 });
    expect(() => sumMoney([])).toThrow();
    expect(() =>
      sumMoney([
        { amountMinor: '100', currency: 'USD', exponent: 2 },
        { amountMinor: '100', currency: 'EUR', exponent: 2 },
      ]),
    ).toThrow();
    expect(() =>
      sumMoney([
        { amountMinor: '100', currency: 'USD', exponent: 2 },
        { amountMinor: '100', currency: 'USD', exponent: 3 },
      ]),
    ).toThrow();
  });

  it('conserves every minor unit with stable line-id ties, including credits', () => {
    const weights = [
      { id: 'c', weight: '1' },
      { id: 'a', weight: '1' },
      { id: 'b', weight: '1' },
    ];
    expect(allocateMinor('100', weights)).toEqual({ a: '34', b: '33', c: '33' });
    expect(allocateMinor('-100', weights)).toEqual({ a: '-34', b: '-33', c: '-33' });
    expect(
      allocateMinor('5', [
        { id: 'a', weight: '0' },
        { id: 'b', weight: '2' },
      ]),
    ).toEqual({ a: '0', b: '5' });
    expect(() => allocateMinor('1', [{ id: 'a', weight: '0' }])).toThrow();
    expect(() =>
      allocateMinor('1', [
        { id: 'a', weight: '1' },
        { id: 'a', weight: '1' },
      ]),
    ).toThrow();
  });

  it('requires evidenced unit conversion and refuses recurring results', () => {
    const conversion = {
      fromUnit: 'case',
      toUnit: 'each',
      numerator: '12',
      denominator: '1',
      evidenceId: 'label-1',
    };
    expect(convertQuantity('2', 'case', 'each', conversion)).toBe('24');
    expect(convertQuantity('1.25', 'case', 'each', conversion)).toBe('15');
    expect(convertQuantity(null, 'case', 'each', conversion)).toBeNull();
    expect(() => convertQuantity('2', 'case', 'each', null)).toThrow();
    expect(() => convertQuantity('2', 'box', 'each', conversion)).toThrow();
    expect(() =>
      convertQuantity('1', 'case', 'each', { ...conversion, denominator: '3', numerator: '1' }),
    ).toThrow();
  });
});
