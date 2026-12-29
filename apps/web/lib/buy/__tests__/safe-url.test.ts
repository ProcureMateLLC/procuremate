import { describe, it, expect } from 'vitest';
import { safeHttpUrl, safeVendorWebsite } from '../safe-url';

describe('safeHttpUrl', () => {
  it('passes absolute http(s) URLs', () => {
    expect(safeHttpUrl('https://a.com/p?x=1')).toBe('https://a.com/p?x=1');
    expect(safeHttpUrl('HTTP://a.com')).toBe('HTTP://a.com');
  });
  it('rejects everything else', () => {
    expect(safeHttpUrl(null)).toBeNull();
    expect(safeHttpUrl(undefined)).toBeNull();
    expect(safeHttpUrl('')).toBeNull();
    expect(safeHttpUrl('javascript:alert(1)')).toBeNull();
    expect(safeHttpUrl('data:text/html,x')).toBeNull();
    expect(safeHttpUrl('amazon.com')).toBeNull();
    expect(safeHttpUrl('//evil.com')).toBeNull();
    expect(safeHttpUrl('https://trusted.example@evil.example/product')).toBeNull();
    expect(safeHttpUrl('https://trusted.example\\@evil.example/product')).toBeNull();
    expect(safeHttpUrl('https://a.com/\nproduct')).toBeNull();
    expect(safeHttpUrl('https://')).toBeNull();
  });
});

describe('safeVendorWebsite', () => {
  it('normalizes bare domains to https', () => {
    expect(safeVendorWebsite('amazon.com')).toBe('https://amazon.com/');
    expect(safeVendorWebsite(' walmart.com/business ')).toBe('https://walmart.com/business');
  });
  it('keeps valid absolute http(s)', () => {
    expect(safeVendorWebsite('https://uline.com')).toBe('https://uline.com/');
  });
  it('rejects host-smuggling and non-http schemes', () => {
    expect(safeVendorWebsite('//evil.com')).toBeNull();
    expect(safeVendorWebsite('\\\\evil.com')).toBeNull();
    expect(safeVendorWebsite('javascript:alert(1)')).toBeNull();
    expect(safeVendorWebsite('https://amazon.com@evil.com')).toBeNull();
    expect(safeVendorWebsite(null)).toBeNull();
  });
});
