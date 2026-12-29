import { describe, expect, it } from 'vitest';
import { productImageSrc } from '../product-image-src';

/** Parse the helper's output so assertions read as intent, not string order. */
function params(src: string | null): URLSearchParams {
  expect(src).not.toBeNull();
  return new URL(src!, 'https://app.example.com').searchParams;
}

describe('productImageSrc', () => {
  it('points at our own proxy, never the retailer directly', () => {
    const src = productImageSrc({
      productUrl: 'https://www.walmart.com/ip/gloves/12345',
    });
    expect(src?.startsWith('/api/product-image?')).toBe(true);
  });

  it('sends only the verified product URL', () => {
    const p = params(productImageSrc({ productUrl: 'https://www.walmart.com/ip/gloves/12345' }));
    expect(p.get('url')).toBe('https://www.walmart.com/ip/gloves/12345');
  });

  it('never emits a name-search param — a wrong photo is worse than none (PM-466)', () => {
    // The old `q` fallback illustrated products with whatever image topped a
    // Wikipedia search for the name: brand logos, places, people. If this
    // assertion fails, someone has re-added a name-guess lookup — don't.
    const p = params(productImageSrc({ productUrl: 'https://www.walmart.com/ip/soap/9' }));
    expect(p.has('q')).toBe(false);
    expect([...p.keys()]).toEqual(['url']);
  });

  it('returns null when the item has no product URL, so no request is made', () => {
    expect(productImageSrc({ productUrl: null })).toBeNull();
  });

  it('treats a blank product URL as absent rather than sending an empty param', () => {
    expect(productImageSrc({ productUrl: '   ' })).toBeNull();
  });

  it('encodes URLs that would otherwise break the query string', () => {
    const src = productImageSrc({
      productUrl: 'https://www.walmart.com/ip/gloves l & xl/12345',
    });
    expect(src).not.toContain(' ');
    expect(params(src).get('url')).toBe('https://www.walmart.com/ip/gloves l & xl/12345');
  });
});
