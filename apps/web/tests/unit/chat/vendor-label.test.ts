import { describe, expect, it } from 'vitest';
import { vendorLabel } from '@/components/chat/mate-conversation';

describe('vendorLabel', () => {
  it('derives a friendly vendor name from a bare URL (text === href)', () => {
    const href = 'https://beverages2u.com/product/bai-kula-watermelon-12-pack';
    expect(vendorLabel(href, href)).toBe('Beverages2u');
  });

  it('strips a www. prefix before deriving the name', () => {
    const href = 'https://www.webstaurantstore.com/item/123';
    expect(vendorLabel(href, href)).toBe('Webstaurantstore');
  });

  it('prefers an explicit link label over the host', () => {
    expect(vendorLabel('https://beverages2u.com/x', 'Beverages2u — 12-pack')).toBe(
      'Beverages2u — 12-pack',
    );
  });

  it('does NOT treat a label that is itself a URL as the vendor name', () => {
    const href = 'https://brookshires.com/p/1';
    // remark-gfm autolinks bare URLs, so the child text is the URL again → derive host.
    expect(vendorLabel(href, 'http://brookshires.com/p/1')).toBe('Brookshires');
  });

  it('falls back to the text when the href is not a parseable URL', () => {
    expect(vendorLabel('not a url', 'Local pickup')).toBe('Local pickup');
  });
});
