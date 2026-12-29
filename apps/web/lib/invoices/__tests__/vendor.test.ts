import { describe, expect, it } from 'vitest';
import {
  UNKNOWN_VENDOR_LABEL,
  normalizeVendorName,
  displayVendorName,
} from '@/lib/invoices/vendor';

describe('normalizeVendorName', () => {
  it('returns a clean external vendor name unchanged', () => {
    expect(normalizeVendorName('Uline')).toBe('Uline');
    expect(normalizeVendorName('Costco Wholesale')).toBe('Costco Wholesale');
    expect(normalizeVendorName('Sysco Corp.')).toBe('Sysco Corp.');
  });

  it('trims surrounding whitespace', () => {
    expect(normalizeVendorName('  Uline  ')).toBe('Uline');
  });

  it('treats missing / empty values as no vendor', () => {
    expect(normalizeVendorName(null)).toBeNull();
    expect(normalizeVendorName(undefined)).toBeNull();
    expect(normalizeVendorName('')).toBeNull();
    expect(normalizeVendorName('   ')).toBeNull();
  });

  it('treats placeholder sentinels as no vendor', () => {
    expect(normalizeVendorName('<UNKNOWN>')).toBeNull();
    expect(normalizeVendorName('UNKNOWN')).toBeNull();
    expect(normalizeVendorName('Unknown vendor')).toBeNull();
    expect(normalizeVendorName('unknown supplier')).toBeNull();
    expect(normalizeVendorName('N/A')).toBeNull();
    expect(normalizeVendorName('none')).toBeNull();
    expect(normalizeVendorName('null')).toBeNull();
  });

  it('never records ProcureMate (our own company) as a vendor', () => {
    expect(normalizeVendorName('PROCUREMATE INC.')).toBeNull();
    expect(normalizeVendorName('ProcureMate')).toBeNull();
    expect(normalizeVendorName('procuremate inc')).toBeNull();
    expect(normalizeVendorName('Procure Mate LLC')).toBeNull();
    expect(normalizeVendorName('ProcureMate AI')).toBeNull();
  });

  it("never records the caller's own organization as a vendor", () => {
    expect(normalizeVendorName("Anna's Shelter", "Anna's Shelter")).toBeNull();
    // Suffix / punctuation differences still match the org.
    expect(normalizeVendorName("Anna's Shelter, LLC", "Anna's Shelter")).toBeNull();
    expect(normalizeVendorName('Annas Shelter Inc.', "Anna's Shelter")).toBeNull();
  });

  it('keeps a real vendor even when an org name is provided', () => {
    expect(normalizeVendorName('Uline', "Anna's Shelter")).toBe('Uline');
  });

  it('ignores a blank org name', () => {
    expect(normalizeVendorName('Uline', '')).toBe('Uline');
    expect(normalizeVendorName('Uline', null)).toBe('Uline');
  });
});

describe('displayVendorName', () => {
  it('uses the single canonical label for any non-vendor', () => {
    expect(displayVendorName(null)).toBe(UNKNOWN_VENDOR_LABEL);
    expect(displayVendorName('<UNKNOWN>')).toBe(UNKNOWN_VENDOR_LABEL);
    expect(displayVendorName('Unknown vendor')).toBe(UNKNOWN_VENDOR_LABEL);
    expect(displayVendorName('PROCUREMATE INC.')).toBe(UNKNOWN_VENDOR_LABEL);
    expect(displayVendorName("Anna's Shelter", "Anna's Shelter")).toBe(UNKNOWN_VENDOR_LABEL);
  });

  it('shows a real vendor name as-is', () => {
    expect(displayVendorName('Uline')).toBe('Uline');
  });

  it('canonical label is stable', () => {
    expect(UNKNOWN_VENDOR_LABEL).toBe('Unknown vendor');
  });
});
