import { describe, expect, it } from 'vitest';
import { extractProductImage } from '../product-page-image';

const page = 'https://www.target.com/p/wipes/-/A-53133307';
const script = (value: unknown) =>
  `<script type="application/ld+json">${JSON.stringify(value)}</script>`;

describe('exact retailer product pictures', () => {
  it('prefers the product image over a social banner and ignores related products', () => {
    const html =
      script({
        '@graph': [
          { '@type': 'Product', url: '/p/other/-/A-2', image: 'https://cdn.example/other.jpg' },
          {
            '@type': 'Product',
            url: page,
            image: [
              {
                '@type': 'ImageObject',
                contentUrl: 'https://target.scene7.com/is/image/Target/exact',
              },
            ],
          },
        ],
      }) + '<meta property="og:image" content="https://cdn.example/share.jpg">';
    expect(extractProductImage(html, page)).toBe('https://target.scene7.com/is/image/Target/exact');
  });
  it('reads metadata after the old 200KB cutoff, with reversed attribute order and entities', () => {
    const html =
      ' '.repeat(250_000) +
      '<meta content="https://target.scene7.com/exact?wid=640&amp;fmt=webp" property="og:image">';
    expect(extractProductImage(html, page)).toBe(
      'https://target.scene7.com/exact?wid=640&fmt=webp',
    );
  });
  it('does not substitute an image from a recommendations list', () => {
    expect(
      extractProductImage(
        script({
          '@type': 'ItemList',
          itemListElement: [{ '@type': 'Product', image: 'https://cdn.example/wrong.jpg' }],
        }),
        page,
      ),
    ).toBeNull();
  });
  it('supports a single Product image array and relative URLs', () => {
    expect(
      extractProductImage(
        script({ '@type': 'Product', image: ['/logo.png', '/exact-product.jpg'] }),
        page,
      ),
    ).toBe('https://www.target.com/exact-product.jpg');
  });
  it('skips malformed data and unsafe image schemes', () => {
    expect(
      extractProductImage(
        '<script type="application/ld+json">broken</script>' +
          script({ '@type': 'Product', image: 'javascript:alert(1)' }),
        page,
      ),
    ).toBeNull();
  });
});
