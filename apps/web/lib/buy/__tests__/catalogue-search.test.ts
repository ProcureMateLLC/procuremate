import { describe, it, expect } from 'vitest';
import {
  isSearchableQuery,
  MAX_RETAILERS_PER_SEARCH,
  packSizeFromTitle,
  retailersToSearch,
  selectCatalogueOffers,
  selectedListingPhoto,
  storeListingPrice,
  type CatalogueListing,
} from '../catalogue-search';
import { SUPPORTED_RETAILERS } from '@/lib/ordering/retailer';

const listing = (over: Partial<CatalogueListing> = {}): CatalogueListing => ({
  retailer: 'amazon',
  title: 'Nitrile Exam Gloves, Medium',
  brand: 'MedPride',
  imageUrl: 'https://m.media-amazon.com/images/I/abc.jpg',
  priceCents: 1000,
  shipPriceCents: 0,
  url: 'https://www.amazon.com/dp/B000',
  ...over,
});

describe('retailersToSearch', () => {
  it('only ever offers retailers we can actually place an order through', () => {
    // A price we cannot buy is a dead end with extra steps.
    for (const key of retailersToSearch()) {
      expect(SUPPORTED_RETAILERS).toContain(key);
    }
  });

  it('caps the fan-out, because each retailer is a metered call', () => {
    expect(retailersToSearch()).toHaveLength(MAX_RETAILERS_PER_SEARCH);
    expect(retailersToSearch([], 1)).toHaveLength(1);
  });

  it('asks the stores this workspace has linked first — those results can be bought here', () => {
    expect(retailersToSearch(['ebay', 'homedepot'])).toEqual(['homedepot', 'ebay', 'amazon']);
    // A linked store the rail does not know cannot promote itself into the list.
    expect(retailersToSearch(['costco' as never])).toEqual(['amazon', 'walmart', 'homedepot']);
  });
});

describe('isSearchableQuery', () => {
  it.each(['gauze pads', 'abc'])('accepts %j', (q) => {
    expect(isSearchableQuery(q)).toBe(true);
  });

  it.each([
    ['empty', ''],
    ['whitespace', '   '],
    ['too short to mean anything', 'ab'],
    ['absurdly long', 'x'.repeat(121)],
  ])('refuses to spend a metered call on %s', (_label, q) => {
    expect(isSearchableQuery(q)).toBe(false);
  });
});

describe('packSizeFromTitle', () => {
  it.each([
    ['Nitrile Exam Gloves, Pack of 100', 100],
    ['Bounty Paper Towels, 12 Rolls', 12],
    ['Dawn Dish Soap 24 Count', 24],
    ['Lysol Wipes 80ct', 80],
    ['Water Bottles, 24 x 16.9 fl oz', 24],
    ['Case of 6 gallons', 6],
    ['Vinyl gloves 100-pack', 100],
    // What one unit holds is not how many are bought.
    ['Charmin Ultra Soft, 6 Mega Rolls, 255 Sheets Per Roll', 6],
    ['Charmin Ultra Soft 255 Sheets Per Roll, 6 Mega Rolls = 24 Regular Rolls', 6],
    ['Charmin Ultra Soft Toilet Paper 6 Mega Rolls, 231 Sheets/Roll', 6],
    ['Scott 1000 Sheets Per Roll, 12 Toilet Paper Rolls, Bath Tissue', 12],
    ['Kleenex 100 Count per Box, 3 Boxes', 3],
    // A bare sheet count is the answer only when nothing else is counted.
    ['Charmin Ultra Soft, 231 Sheets, 6 Mega Rolls', 6],
    ['Charmin Ultra Soft 6 Mega Roll 231 Sheets', 6],
    ['Printer Paper, 500 Sheets', 500],
    // A size between the count and its unit is not a describing word.
    ['12 x 16 oz bottles', 12],
    ['Bounty 2 ply 8 double rolls', 8],
  ])('reads %j as a pack of %d', (title, expected) => {
    expect(packSizeFromTitle(title)).toBe(expected);
  });

  it.each([
    ['a weight, not a count', 'Flour 3 lb bag'],
    ['a ply', 'Toilet paper 2-ply'],
    ['a ply before the unit', '2-Ply Toilet Rolls'],
    ['a single unit', 'Pack of 1 stapler'],
    ['a size in a model number', 'Model X200 Blender'],
    ['nothing at all', 'Hand soap refill'],
  ])('leaves %s alone', (_label, title) => {
    expect(packSizeFromTitle(title)).toBeNull();
  });
});

describe('selectCatalogueOffers', () => {
  it('keeps a real priced listing on the retailer’s own domain, with its own title and photo', () => {
    const [got] = selectCatalogueOffers([listing()]);
    expect(got).toEqual({
      retailer: 'amazon',
      retailerLabel: 'Amazon',
      title: 'Nitrile Exam Gloves, Medium',
      brand: 'MedPride',
      imageUrl: 'https://m.media-amazon.com/images/I/abc.jpg',
      packPrice: 10,
      unitPrice: 10,
      packSize: null,
      shipping: 0,
      productUrl: 'https://www.amazon.com/dp/B000',
    });
  });

  it('spreads the listing price over the pack its title names', () => {
    const [got] = selectCatalogueOffers([
      listing({ title: 'Nitrile Exam Gloves, 100 Count', priceCents: 1250 }),
    ]);
    expect(got).toMatchObject({ packSize: 100, packPrice: 12.5, unitPrice: 0.13 });
  });

  // The per-unit figure is rounded to the cent; multiplying it back up would
  // show $40.00 for a $44.50 box. The listing keeps its own price.
  it('keeps the listing’s own price, which the rounded unit price cannot rebuild', () => {
    const [got] = selectCatalogueOffers([
      listing({ title: 'Nitrile Exam Gloves, 1000 Count', priceCents: 4450 }),
    ]);
    expect(got).toMatchObject({ packSize: 1000, packPrice: 44.5, unitPrice: 0.04 });
  });

  it.each([
    ['no price', { priceCents: 0 }],
    ['a negative price', { priceCents: -3 }],
    ['no URL', { url: null }],
    ['no title', { title: '  ' }],
  ])('drops a listing with %s', (_label, over) => {
    expect(selectCatalogueOffers([listing(over)])).toEqual([]);
  });

  it('drops a listing whose URL is on a DIFFERENT host than the retailer', () => {
    // Zinc orders BY URL — an off-domain link produces an order that cannot be
    // placed.
    expect(selectCatalogueOffers([listing({ url: 'https://reviews.test/amazon' })])).toEqual([]);
  });

  it('accepts a subdomain of the retailer', () => {
    expect(
      selectCatalogueOffers([listing({ url: 'https://smile.amazon.com/dp/B000' })]),
    ).toHaveLength(1);
  });

  it('refuses a non-http scheme, for the page and for the photo', () => {
    expect(selectCatalogueOffers([listing({ url: 'javascript:alert(1)' })])).toEqual([]);
    const [got] = selectCatalogueOffers([listing({ imageUrl: 'javascript:alert(1)' })]);
    expect(got?.imageUrl).toBeNull();
  });

  it('refuses an unknown retailer key', () => {
    expect(
      selectCatalogueOffers([
        listing({ retailer: 'costco' as unknown as 'amazon', url: 'https://costco.com/p' }),
      ]),
    ).toEqual([]);
  });

  it('keeps one row per product page when a store returns the same page twice, the cheaper one', () => {
    // Zinc lists each variant of one Amazon product as its own result, and they
    // all collapse to the same /dp/ page — two rows for one page is a duplicate,
    // and the row key is the page URL.
    const got = selectCatalogueOffers([
      listing({ priceCents: 1300, url: 'https://www.amazon.com/dp/B0CKWK2KJD' }),
      listing({ priceCents: 1100, url: 'https://www.amazon.com/dp/B0CKWK2KJD' }),
      listing({ priceCents: 1200, url: 'https://www.amazon.com/dp/B0C3SSXL4K' }),
    ]);
    expect(got.map((o) => [o.productUrl, o.unitPrice])).toEqual([
      ['https://www.amazon.com/dp/B0CKWK2KJD', 11],
      ['https://www.amazon.com/dp/B0C3SSXL4K', 12],
    ]);
  });

  it('ranks by landed unit cost, so shipping cannot hide a worse deal', () => {
    const got = selectCatalogueOffers([
      listing({ priceCents: 900, shipPriceCents: 2000 }), // landed 29
      listing({ priceCents: 1200, shipPriceCents: 0, url: 'https://www.amazon.com/dp/B001' }), // landed 12
    ]);
    expect(got.map((o) => o.unitPrice)).toEqual([12, 9]);
  });

  it('spreads shipping across the pack rather than over the unit', () => {
    const got = selectCatalogueOffers([
      listing({ title: 'Gloves, 100 Count', priceCents: 100_000, shipPriceCents: 10_000 }), // landed 11/unit
      listing({ priceCents: 1200, shipPriceCents: 0, url: 'https://www.amazon.com/dp/B001' }), // landed 12
    ]);
    expect(got[0]?.packSize).toBe(100);
  });
});

describe('storeListingPrice', () => {
  it('turns a listing into a per-unit price row at the store its page belongs to', () => {
    expect(
      storeListingPrice({
        productUrl: 'https://www.walmart.com/ip/Band-Aid/997682366',
        packPrice: 12.99,
        packSize: 12,
        shipping: 5.991,
      }),
    ).toEqual({
      ok: true,
      price: {
        retailer: 'walmart',
        source: 'https://www.walmart.com/ip/Band-Aid/997682366',
        unitPrice: 1.08,
        packSize: 12,
        shipping: 5.99,
        imageUrl: null,
      },
    });
  });

  it('keeps the listing photo from the same catalogue answer (PM-520)', () => {
    const priced = storeListingPrice({
      productUrl: 'https://www.walmart.com/ip/listerine-total-care/12345',
      packPrice: 7.49,
      packSize: 1,
      shipping: 0,
      imageUrl: 'https://i5.walmartimages.com/seo/listerine.jpg',
    });
    expect(priced).toMatchObject({
      ok: true,
      price: { imageUrl: 'https://i5.walmartimages.com/seo/listerine.jpg' },
    });
  });

  it.each([
    ['plain http', 'http://images.example.com/a.jpg'],
    ['a script url', 'javascript:alert(1)'],
    ['embedded credentials', 'https://user:pw@images.example.com/a.jpg'],
    ['blank', '   '],
  ])('drops an unusable photo (%s) but still saves the price', (_label, imageUrl) => {
    expect(
      storeListingPrice({
        productUrl: 'https://www.amazon.com/dp/B000ABCDEF',
        packPrice: 4.5,
        packSize: 1,
        shipping: null,
        imageUrl,
      }),
    ).toMatchObject({ ok: true, price: { imageUrl: null } });
  });

  it('refuses an unknown pack instead of assuming a single base unit', () => {
    expect(
      storeListingPrice({
        productUrl: 'https://www.amazon.com/dp/B000ABCDEF',
        packPrice: 4.5,
        packSize: null,
        shipping: null,
      }),
    ).toMatchObject({
      ok: false,
      reason: 'pack_size_required',
    });
  });

  it('refuses a page that is not at a store the rail orders from', () => {
    expect(
      storeListingPrice({
        productUrl: 'https://www.example.com/p/1',
        packPrice: 4.5,
        packSize: null,
        shipping: null,
      }),
    ).toEqual({ ok: false, reason: 'not_orderable' });
  });

  it('does not make a retired Target listing orderable even with a known pack', () => {
    expect(
      storeListingPrice({
        productUrl: 'https://www.target.com/p/listerine-total-care/-/A-12345',
        packPrice: 7.49,
        packSize: 1,
        shipping: 0,
        imageUrl: 'https://target.scene7.com/is/image/Target/GUEST_abc',
      }),
    ).toEqual({ ok: false, reason: 'not_orderable' });
  });

  it('refuses a listing whose unit price rounds to nothing', () => {
    expect(
      storeListingPrice({
        productUrl: 'https://www.amazon.com/dp/B000ABCDEF',
        packPrice: 0.99,
        packSize: 1000,
        shipping: null,
      }),
    ).toEqual({ ok: false, reason: 'unit_price_too_small' });
  });
});

describe('selectedListingPhoto', () => {
  it('reads the https photo kept beside a picked listing (PM-520)', () => {
    expect(
      selectedListingPhoto({
        identity: { title: 'Scott 12 Rolls' },
        imageUrl: 'https://m.media-amazon.com/images/I/abc.jpg',
      }),
    ).toBe('https://m.media-amazon.com/images/I/abc.jpg');
  });

  it.each([
    ['no photo kept', { identity: {} }],
    ['a plain http photo', { imageUrl: 'http://images.example.com/a.jpg' }],
    ['a script url', { imageUrl: 'javascript:alert(1)' }],
    ['a non-string photo', { imageUrl: 42 }],
    ['no listing', null],
    ['not an object', 'https://m.media-amazon.com/images/I/abc.jpg'],
  ])('returns nothing for %s', (_label, value) => {
    expect(selectedListingPhoto(value)).toBeNull();
  });
});
