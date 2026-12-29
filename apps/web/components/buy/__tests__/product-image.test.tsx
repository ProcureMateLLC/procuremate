import { describe, it, expect } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
import { ProductImage } from '../product-image';

const img = (c: HTMLElement) => c.querySelector('img');
const fallback = (c: HTMLElement) => c.querySelector('.rcard-media-fallback');

function sourceUrl(container: HTMLElement): URL {
  const rendered = img(container)?.getAttribute('src') ?? '';
  const optimized = new URL(rendered, 'https://x.test');
  const source =
    optimized.pathname === '/_next/image' ? optimized.searchParams.get('url') : rendered;
  return new URL(source ?? '', 'https://x.test');
}

describe('ProductImage', () => {
  it('fetches from the browser directly — never through the next/image optimizer (PM-431)', () => {
    // The optimizer fetches server-side without the viewer's cookies; the
    // proxy requires a session, so an optimized src can only ever 401.
    const { container } = render(
      <ProductImage name="Gauze" category={null} productUrl="https://www.target.com/p/x/-/A-1" />,
    );
    const rendered = img(container)?.getAttribute('src') ?? '';
    expect(rendered.startsWith('/api/product-image?')).toBe(true);
    expect(rendered).not.toContain('/_next/image');
  });

  it('loads the photo through our proxy, never the retailer directly', () => {
    const { container } = render(
      <ProductImage
        name="Nitrile Gloves"
        category="ppe"
        productUrl="https://www.walmart.com/ip/gloves/1"
      />,
    );
    const src = sourceUrl(container);
    expect(src.pathname).toBe('/api/product-image');
    expect(src.searchParams.get('url')).toBe('https://www.walmart.com/ip/gloves/1');
  });

  it('renders the icon — no request at all — when the item has no product URL (PM-466)', () => {
    // There is deliberately no name-based photo lookup: it illustrated products
    // with whatever image topped a Wikipedia search for the name (brand logos,
    // places, people). The calm category icon is the correct card here.
    const { container } = render(
      <ProductImage name="Bleach 1 gal" category={null} productUrl={null} />,
    );
    expect(img(container)).toBeNull();
    expect(fallback(container)).not.toBeNull();
  });

  it('never sends the product name to the image endpoint (PM-466)', () => {
    const { container } = render(
      <ProductImage
        name="Black Soap"
        category="personal_care"
        productUrl="https://www.walmart.com/ip/soap/9"
      />,
    );
    const src = sourceUrl(container);
    expect(src.searchParams.has('q')).toBe(false);
    expect(src.searchParams.get('url')).toBe('https://www.walmart.com/ip/soap/9');
  });

  it('lazy-loads, so a hundred-card board does not fire a hundred requests at once', () => {
    const { container } = render(
      <ProductImage name="Gauze" category={null} productUrl="https://www.target.com/p/x/-/A-1" />,
    );
    expect(img(container)?.getAttribute('loading')).toBe('lazy');
  });

  it('falls back to the category icon when the image fails to load', () => {
    const { container } = render(
      <ProductImage
        name="Gauze"
        category="medical"
        productUrl="https://www.target.com/p/x/-/A-1"
      />,
    );
    expect(img(container)).not.toBeNull();
    expect(fallback(container)).toBeNull();

    // A miss is the COMMON case (no product URL, JS-rendered store page) — it
    // must look deliberate, not broken.
    fireEvent.error(img(container)!);

    expect(img(container)).toBeNull();
    expect(fallback(container)).not.toBeNull();
  });

  it('renders the icon without requesting anything when there is nothing to look up', () => {
    const { container } = render(<ProductImage name="   " category={null} productUrl={null} />);
    expect(img(container)).toBeNull();
    expect(fallback(container)).not.toBeNull();
  });

  it('retries when a re-scan gives the item a new product URL', () => {
    // The failure is remembered per-src, not as a bare boolean, so a card whose
    // URL changes under it is not stuck showing the icon forever.
    const { container, rerender } = render(
      <ProductImage name="Gauze" category={null} productUrl="https://www.target.com/p/a/-/A-1" />,
    );
    fireEvent.error(img(container)!);
    expect(img(container)).toBeNull();

    rerender(
      <ProductImage name="Gauze" category={null} productUrl="https://www.target.com/p/b/-/A-2" />,
    );
    expect(img(container)).not.toBeNull();
  });
});
