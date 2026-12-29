import { describe, expect, it } from 'vitest';
import { rasterContentType } from '../raster-type';

const ascii = (value: string) => new TextEncoder().encode(value);
const webp = new Uint8Array([
  82, 73, 70, 70, 12, 0, 0, 0, 87, 69, 66, 80, 86, 80, 56, 32, 0, 0, 0, 0,
]);
const avif = new Uint8Array([
  0, 0, 0, 24, 102, 116, 121, 112, 109, 105, 102, 49, 0, 0, 0, 0, 97, 118, 105, 102, 109, 105, 102,
  49,
]);

describe('raster response type', () => {
  it.each([
    ['image/jpeg', new Uint8Array([255, 216, 255, 224])],
    ['image/png', new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])],
    ['image/gif', ascii('GIF87a')],
    ['image/gif', ascii('GIF89a')],
    ['image/webp', webp],
    ['image/avif', avif],
  ])('accepts matching %s signatures', (type, bytes) => {
    expect(rasterContentType(bytes, type)).toBe(type);
    expect(rasterContentType(bytes, ` ${type.toUpperCase()}; charset=binary`)).toBe(type);
  });

  it.each(['image/png', 'image/jpeg', 'image/gif', 'image/avif', 'image/webp', 'image/svg+xml'])(
    'refuses XML and truncated bytes labeled %s',
    (type) => {
      expect(rasterContentType(ascii('<svg onload="alert(1)"/>'), type)).toBeNull();
      expect(rasterContentType(new Uint8Array(), type)).toBeNull();
    },
  );

  it('refuses MIME/signature mismatches and malformed image containers', () => {
    expect(rasterContentType(webp, 'image/png')).toBeNull();
    expect(rasterContentType(new Uint8Array([...webp, 0]), 'image/webp')).toBeNull();
    expect(
      rasterContentType(new Uint8Array([0, 0, 0, 64, ...avif.slice(4)]), 'image/avif'),
    ).toBeNull();
    expect(rasterContentType(ascii('abcdefghijkl'), 'image/gif')).toBeNull();
  });
});
