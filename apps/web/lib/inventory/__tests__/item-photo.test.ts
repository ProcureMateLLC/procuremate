import { describe, expect, it } from 'vitest';
import { pickItemPhoto, pickItemPhotos } from '../item-photo';

const amazon = 'https://m.media-amazon.com/images/I/a.jpg';
const walmart = 'https://i5.walmartimages.com/asr/b.jpg';
const picked = 'https://m.media-amazon.com/images/I/picked.jpg';

describe('pickItemPhoto', () => {
  it('uses the newest photo saved with one of the item’s prices', () => {
    expect(
      pickItemPhoto({
        prices: [
          { image_url: walmart, quoted_at: '2026-10-27T10:00:00Z' },
          { image_url: amazon, quoted_at: '2026-10-26T10:00:00Z' },
          { image_url: null, quoted_at: '2026-10-28T10:00:00Z' },
        ],
        listings: [{ imageUrl: picked }],
      }),
    ).toBe(walmart);
  });

  it('falls back to the photo kept with a picked listing when no price has one', () => {
    expect(pickItemPhoto({ prices: [], listings: [{ identity: {} }, { imageUrl: picked }] })).toBe(
      picked,
    );
  });

  it('never shows an unsafe address', () => {
    expect(
      pickItemPhoto({
        prices: [{ image_url: 'javascript:alert(1)', quoted_at: '2026-10-27T10:00:00Z' }],
        listings: [{ imageUrl: 'http://images.example.com/a.jpg' }],
      }),
    ).toBeNull();
  });
});

describe('pickItemPhotos', () => {
  it('keys each item’s photo by its id and shares a product’s picked photo across rooms', () => {
    const photos = pickItemPhotos({
      items: [
        { id: 'priced', canonical_item_id: 'c1' },
        { id: 'room-2', canonical_item_id: 'c2' },
        { id: 'room-3', canonical_item_id: 'c2' },
        { id: 'none', canonical_item_id: null },
      ],
      prices: [
        { inventory_item_id: 'priced', image_url: amazon, quoted_at: '2026-10-27T10:00:00Z' },
      ],
      listings: [{ canonical_item_id: 'c2', selected_listing: { imageUrl: picked } }],
    });
    expect(Object.fromEntries(photos)).toEqual({
      priced: amazon,
      'room-2': picked,
      'room-3': picked,
    });
  });
});
