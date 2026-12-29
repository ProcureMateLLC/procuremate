// @vitest-environment jsdom
import { describe, it, expect, afterEach, vi } from 'vitest';
import { downscaleImageFile } from '@/lib/images/downscale';

describe('downscaleImageFile', () => {
  it('returns non-image files unchanged', async () => {
    const pdf = new File(['%PDF'], 'invoice.pdf', { type: 'application/pdf' });
    expect(await downscaleImageFile(pdf)).toBe(pdf);
  });

  it('falls back to the original when the browser can’t decode it (no canvas in jsdom)', async () => {
    // jsdom has no createImageBitmap; the helper must catch that and return the
    // original file rather than throwing and breaking the upload.
    const img = new File([new Uint8Array([1, 2, 3])], 'shelf.jpg', { type: 'image/jpeg' });
    expect(await downscaleImageFile(img)).toBe(img);
  });

  describe('EXIF orientation', () => {
    afterEach(() => {
      Reflect.deleteProperty(globalThis, 'createImageBitmap');
    });

    it('requests EXIF rotation baked into the decoded bitmap', async () => {
      // jsdom has no createImageBitmap and no 2d canvas context, so this stubs
      // just enough of createImageBitmap to observe the call — the encode step
      // still fails closed afterward (no canvas context) and falls back to the
      // original file, which is fine: this test only pins the orientation ask.
      const close = vi.fn();
      const createImageBitmap = vi.fn().mockResolvedValue({ width: 100, height: 100, close });
      vi.stubGlobal('createImageBitmap', createImageBitmap);

      const img = new File([new Uint8Array([1, 2, 3])], 'shelf.jpg', { type: 'image/jpeg' });
      const result = await downscaleImageFile(img);

      expect(createImageBitmap).toHaveBeenCalledWith(img, { imageOrientation: 'from-image' });
      expect(close).toHaveBeenCalled();
      expect(result).toBe(img);
    });

    it('falls back gracefully when createImageBitmap rejects the orientation option', async () => {
      // Some test doubles (or older engines) don't understand a second
      // options argument at all and throw rather than ignoring it — the
      // existing try/catch around bitmap creation must still degrade to the
      // original file rather than throwing out of downscaleImageFile.
      const createImageBitmap = vi.fn().mockRejectedValue(new TypeError('unsupported option'));
      vi.stubGlobal('createImageBitmap', createImageBitmap);

      const img = new File([new Uint8Array([1, 2, 3])], 'shelf.jpg', { type: 'image/jpeg' });
      await expect(downscaleImageFile(img)).resolves.toBe(img);
    });
  });
});
