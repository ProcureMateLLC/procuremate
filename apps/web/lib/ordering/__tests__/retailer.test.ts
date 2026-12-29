import { describe, expect, it } from 'vitest';
import {
  detectRetailer,
  hasLiveOffers,
  isOrderableRetailer,
  retailerHost,
  retailerLabel,
  SUPPORTED_RETAILERS,
} from '../retailer';

describe('detectRetailer', () => {
  it('extracts an ASIN from an Amazon /dp/ URL', () => {
    expect(detectRetailer('https://www.amazon.com/dp/B07JGBW826')).toEqual({
      retailer: 'amazon',
      productId: 'B07JGBW826',
      url: 'https://www.amazon.com/dp/B07JGBW826',
    });
  });

  it('extracts an ASIN from a /gp/product/ URL with a query string', () => {
    const r = detectRetailer('https://www.amazon.com/gp/product/B001FB2CES?th=1');
    expect(r?.retailer).toBe('amazon');
    expect(r?.productId).toBe('B001FB2CES');
  });

  it('extracts an ASIN from a slugged product URL', () => {
    const r = detectRetailer(
      'https://www.amazon.com/Purell-Hand-Sanitizer/dp/B00061MSGE/ref=sr_1_3',
    );
    expect(r?.productId).toBe('B00061MSGE');
  });

  it('extracts a Walmart item id', () => {
    const r = detectRetailer('https://www.walmart.com/ip/Purell-Gel/145678923');
    expect(r).toEqual({
      retailer: 'walmart',
      productId: '145678923',
      url: 'https://www.walmart.com/ip/Purell-Gel/145678923',
    });
  });

  // Target left Zinc's catalog on 2026-10-31, so its pages are outside links now.
  it('treats a Target page as an outside link', () => {
    expect(detectRetailer('https://www.target.com/p/purell-gel/-/A-14912090')).toBeNull();
  });

  it('recognises a supported retailer without a parseable product id', () => {
    const r = detectRetailer('https://www.homedepot.com/some/unusual/path');
    expect(r).toEqual({
      retailer: 'homedepot',
      productId: null,
      url: 'https://www.homedepot.com/some/unusual/path',
    });
  });

  it('matches a bare and a regional Amazon host', () => {
    expect(detectRetailer('https://amazon.com/dp/B07JGBW826')?.retailer).toBe('amazon');
    expect(detectRetailer('https://smile.amazon.com/dp/B07JGBW826')?.retailer).toBe('amazon');
  });

  // Security: a lookalike host must never be treated as the real retailer.
  it('rejects lookalike and embedded hosts', () => {
    expect(detectRetailer('https://amazon.com.evil.example/dp/B07JGBW826')).toBeNull();
    expect(detectRetailer('https://evil.example/?u=https://amazon.com/dp/B07JGBW826')).toBeNull();
    expect(detectRetailer('https://notamazon.com/dp/B07JGBW826')).toBeNull();
  });

  it('rejects non-http(s) schemes', () => {
    expect(detectRetailer('javascript:alert(1)//amazon.com/dp/B07JGBW826')).toBeNull();
    expect(detectRetailer('data:text/html,<script>')).toBeNull();
  });

  it('rejects an unsupported retailer', () => {
    expect(detectRetailer('https://www.medline.com/product/x/Z05-PF12345')).toBeNull();
  });

  // Zinc can only order these on its OWN accounts (use_your_account: false), and
  // Costco is not in its catalog at all. Resolving them would mark a card
  // buyable that no connection can ever fulfil.
  it.each(['costco', 'bestbuy', 'lowes'])(
    'does not resolve %s — not own-account orderable',
    (r) => {
      expect(detectRetailer(`https://www.${r}.com/p/thing/12345`)).toBeNull();
    },
  );

  it.each([
    ['ebay', 'https://www.ebay.com/itm/123456789012'],
    ['partstown', 'https://www.partstown.com/hobart/hob00-917676'],
    ['wayfair', 'https://www.wayfair.com/furniture/pdp/abc1234.html'],
  ])('resolves %s, which Zinc supports on your own account', (key, url) => {
    expect(detectRetailer(url)).toEqual({ retailer: key, productId: null, url });
  });

  it('applies the subdomain and lookalike rules to the added hosts', () => {
    expect(detectRetailer('https://wayfair.com/x')?.retailer).toBe('wayfair');
    expect(detectRetailer('https://www.wayfair.com.evil.example/x')).toBeNull();
    expect(detectRetailer('https://notebay.com/itm/1')).toBeNull();
  });

  it('does not treat Walmart Business as walmart.com, which the rail has never ordered from', () => {
    expect(detectRetailer('https://business.walmart.com/ip/Band-Aid/997682366')).toBeNull();
    expect(detectRetailer('https://www.business.walmart.com/ip/997682366')).toBeNull();
    // The consumer store, on any other subdomain, still resolves.
    expect(detectRetailer('https://www.walmart.com/ip/Band-Aid/997682366')?.retailer).toBe(
      'walmart',
    );
  });

  it('does not read a product id out of the query string', () => {
    const r = detectRetailer('https://www.amazon.com/s?k=gloves&ref=/dp/B07JGBW826');
    expect(r?.retailer).toBe('amazon');
    expect(r?.productId).toBeNull();
  });

  it('returns null for empty input', () => {
    expect(detectRetailer(null)).toBeNull();
    expect(detectRetailer(undefined)).toBeNull();
    expect(detectRetailer('')).toBeNull();
    expect(detectRetailer('not a url')).toBeNull();
  });
});

describe('isOrderableRetailer', () => {
  it('accepts a known key and rejects anything else', () => {
    expect(isOrderableRetailer('amazon')).toBe(true);
    expect(isOrderableRetailer('medline')).toBe(false);
  });

  it.each(['costco', 'bestbuy', 'lowes'])('rejects %s', (r) => {
    expect(isOrderableRetailer(r)).toBe(false);
  });

  it.each(['ebay', 'partstown', 'wayfair'])('accepts %s', (r) => {
    expect(isOrderableRetailer(r)).toBe(true);
  });
});

describe('hasLiveOffers', () => {
  // Zinc's per-seller offers read (PM-538) answers for these two stores only.
  it.each(['amazon', 'walmart'] as const)('reads live offers for %s', (key) => {
    expect(hasLiveOffers(key)).toBe(true);
  });

  // The rest encode no product id at all.
  it.each(['homedepot', 'partstown', 'wayfair', 'ebay'] as const)(
    'has no live read for %s',
    (key) => {
      expect(hasLiveOffers(key)).toBe(false);
    },
  );
});

describe('per-retailer facts are total', () => {
  // The real invariant behind the spec object: every orderable retailer must be
  // resolvable from a URL and nameable in the UI. A key with no host is a store
  // the user can connect while nothing ever becomes buyable — a silent dead end
  // that typechecks. Driven off SUPPORTED_RETAILERS so an added store is
  // covered automatically rather than needing someone to remember this file.
  it.each([...SUPPORTED_RETAILERS])('%s resolves from its own registered host', (key) => {
    // Via retailerHost, not `${key}.com` — that all seven keys happen to equal
    // their domain is a coincidence, and asserting it would hide the first
    // retailer whose key differs from its host.
    expect(detectRetailer(`https://www.${retailerHost(key)}/some/path`)?.retailer).toBe(key);
  });

  it.each([...SUPPORTED_RETAILERS])('%s has a non-empty display label', (key) => {
    expect(retailerLabel(key)).toBeTruthy();
  });
});

describe('SUPPORTED_RETAILERS', () => {
  // The set Zinc reports as use_your_account && US. The live catalog check in
  // tests/unit/ordering/catalog-drift.live.test.ts holds this to reality; this
  // one pins it so an accidental edit is caught with no network.
  it('is exactly the own-account orderable set', () => {
    expect([...SUPPORTED_RETAILERS].sort()).toEqual([
      'amazon',
      'ebay',
      'homedepot',
      'partstown',
      'walmart',
      'wayfair',
    ]);
  });
});
