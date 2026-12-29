import { describe, it, expect, vi, beforeEach } from 'vitest';

const convertMock = vi.fn();
vi.mock('heic-convert', () => ({ default: (...args: unknown[]) => convertMock(...args) }));

import { isHeic, heicToJpeg } from '../heic';

beforeEach(() => convertMock.mockReset());

describe('isHeic', () => {
  it('detects HEIC/HEIF by MIME type (case-insensitive)', () => {
    expect(isHeic('image/heic', 'x.jpg')).toBe(true);
    expect(isHeic('image/HEIF', 'x')).toBe(true);
    expect(isHeic('image/heic-sequence', 'x')).toBe(true);
  });

  it('falls back to the filename when the MIME is empty/generic (iOS)', () => {
    expect(isHeic('', 'IMG_1234.HEIC')).toBe(true);
    expect(isHeic('application/octet-stream', 'receipt.heif')).toBe(true);
  });

  it('is false for non-HEIC uploads', () => {
    expect(isHeic('image/jpeg', 'photo.jpg')).toBe(false);
    expect(isHeic('application/pdf', 'invoice.pdf')).toBe(false);
    expect(isHeic('', 'scan.png')).toBe(false);
  });
});

describe('heicToJpeg', () => {
  it('converts via heic-convert and returns a JPEG Buffer', async () => {
    convertMock.mockResolvedValueOnce(new Uint8Array([1, 2, 3]).buffer);
    const out = await heicToJpeg(Buffer.from('heic-bytes'));
    expect(convertMock).toHaveBeenCalledWith(expect.objectContaining({ format: 'JPEG' }));
    expect(Buffer.isBuffer(out)).toBe(true);
    expect([...out]).toEqual([1, 2, 3]);
  });
});
