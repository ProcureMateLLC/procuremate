import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ORG_UPLOADS_MAX_BYTES } from '@/lib/storage/org-uploads';
import {
  BASE64_BODY_BUDGET_BYTES,
  PLATFORM_BODY_LIMIT_BYTES,
  REQUEST_BODY_MAX_BYTES,
  UPLOAD_MAX_BYTES,
  chunkBySize,
  exceedsUploadLimit,
  formatMaxBytes,
  needsDirectUpload,
  tooLargeMessage,
  type UploadResource,
} from '../limits';

describe('upload limits', () => {
  it('keeps the function-body cap under the platform edge limit', () => {
    // The whole point of this module. If this ever inverts, uploads start dying
    // at the edge again with no server log and a bogus "network error".
    expect(REQUEST_BODY_MAX_BYTES).toBeLessThan(PLATFORM_BODY_LIMIT_BYTES);
  });

  it('pins the platform limit to the value measured against production', () => {
    // 4.5 MiB, verified 2026-07-27: 4300 KB -> 401, 4500 KB -> 413
    // FUNCTION_PAYLOAD_TOO_LARGE. Documented so a future edit can't quietly
    // "round it up" without re-measuring.
    expect(PLATFORM_BODY_LIMIT_BYTES).toBe(4_718_592);
  });

  it('never lets a shelf photo exceed what the org-uploads bucket accepts', () => {
    // The bucket rejects anything over its file_size_limit, so a larger app-level
    // cap would be another promise we cannot keep.
    expect(UPLOAD_MAX_BYTES['shelf-photo']).toBeLessThanOrEqual(ORG_UPLOADS_MAX_BYTES);
  });

  it('gives every resource a direct-upload ceiling above the function-body cap', () => {
    // Otherwise the direct path buys nothing over the multipart path.
    for (const [resource, max] of Object.entries(UPLOAD_MAX_BYTES)) {
      expect(max, resource).toBeGreaterThan(REQUEST_BODY_MAX_BYTES);
    }
  });

  describe('needsDirectUpload', () => {
    it('keeps a body at exactly the cap on the multipart path', () => {
      expect(needsDirectUpload(REQUEST_BODY_MAX_BYTES)).toBe(false);
    });

    it('routes one byte over the cap to direct-to-storage', () => {
      expect(needsDirectUpload(REQUEST_BODY_MAX_BYTES + 1)).toBe(true);
    });

    it('routes a typical un-downscalable phone photo to direct-to-storage', () => {
      expect(needsDirectUpload(9 * 1024 * 1024)).toBe(true);
    });
  });

  describe('exceedsUploadLimit', () => {
    it('accepts a file at exactly the resource ceiling', () => {
      expect(exceedsUploadLimit(UPLOAD_MAX_BYTES.invoice, 'invoice')).toBe(false);
    });

    it('rejects one byte past the resource ceiling', () => {
      expect(exceedsUploadLimit(UPLOAD_MAX_BYTES.invoice + 1, 'invoice')).toBe(true);
    });

    it('applies each resource its own ceiling', () => {
      // A 20 MB file is a fine invoice scan and far too big for a shelf photo.
      expect(exceedsUploadLimit(20 * 1024 * 1024, 'invoice')).toBe(false);
      expect(exceedsUploadLimit(20 * 1024 * 1024, 'shelf-photo')).toBe(true);
    });
  });

  describe('chunkBySize', () => {
    const size = (n: number) => n;

    it('returns no chunks for no items', () => {
      expect(chunkBySize([], size, 100)).toEqual([]);
    });

    it('keeps everything in one chunk when it fits', () => {
      expect(chunkBySize([10, 20, 30], size, 100)).toEqual([[10, 20, 30]]);
    });

    it('splits when the budget would be exceeded', () => {
      expect(chunkBySize([60, 60, 60], size, 100)).toEqual([[60], [60], [60]]);
    });

    it('packs consecutive items up to the budget', () => {
      expect(chunkBySize([40, 40, 40, 40], size, 100)).toEqual([
        [40, 40],
        [40, 40],
      ]);
    });

    it('gives an oversized item its own chunk rather than dropping it', () => {
      // Dropping it would reproduce the original defect: a scan that looks
      // complete but silently lost frames.
      const chunks = chunkBySize([10, 500, 10], size, 100);
      expect(chunks.flat()).toEqual([10, 500, 10]);
      expect(chunks).toContainEqual([500]);
    });

    it('never loses an item', () => {
      const items = [30, 70, 10, 90, 5, 60];
      expect(chunkBySize(items, size, 100).flat()).toEqual(items);
    });

    it('leaves headroom under the function body cap for the JSON envelope', () => {
      expect(BASE64_BODY_BUDGET_BYTES).toBeLessThan(REQUEST_BODY_MAX_BYTES);
    });
  });

  describe('user-facing copy', () => {
    it('formats byte counts as whole MB', () => {
      expect(formatMaxBytes(25 * 1024 * 1024)).toBe('25 MB');
    });

    it('states the actual limit rather than blaming the connection', () => {
      const message = tooLargeMessage('invoice');
      expect(message).toContain('25 MB');
      expect(message).not.toMatch(/connection/i);
    });
  });
});

/**
 * Drift guard. The original defect was six routes each hardcoding a cap the
 * platform would never honor (8 MB and 15 MB against a real 4.5 MB edge limit),
 * with nothing tying them together. Unit tests could not catch it because they
 * invoke handlers directly and never cross the Vercel edge — so this asserts the
 * structural property instead: no upload route may carry its own byte cap.
 */
describe('upload routes do not redeclare their own caps', () => {
  const WEB_ROOT = path.resolve(__dirname, '../../..');

  const UPLOAD_ROUTES = [
    'app/api/inventory/photo-parse/route.ts',
    'app/api/inventory/photo-scan/route.ts',
    'app/api/inventory/batch-scan/route.ts',
    'app/api/invoices/extract/route.ts',
    'app/api/invoices/extract-v2/route.ts',
    'lib/invoices/extract-handler.ts',
    'app/api/room-qr/photo-parse/route.ts',
    'app/api/room-qr/invoice-extract/route.ts',
    'app/api/chat/attachments/route.ts',
    'app/api/mobile/chat/attachments/route.ts',
    'lib/chat/attachment-upload.ts',
  ];

  it.each(UPLOAD_ROUTES)('%s declares no local byte cap', (relative) => {
    const source = readFileSync(path.join(WEB_ROOT, relative), 'utf8');
    // A local `const MAX_BYTES = 15 * 1024 * 1024` is exactly the drift this
    // module exists to prevent — the limit must come from lib/uploads/limits.
    expect(source).not.toMatch(/const\s+MAX_BYTES\s*=/);
    expect(source).not.toMatch(/const\s+MAX_B64\s*=/);
  });

  it.each(UPLOAD_ROUTES)('%s sources its limit from lib/uploads', (relative) => {
    const source = readFileSync(path.join(WEB_ROOT, relative), 'utf8');
    if (relative === 'app/api/inventory/photo-parse/route.ts') {
      // The compatibility URL delegates to photo-scan, whose upload limit is
      // checked in the same route list; it must not grow its own upload path.
      expect(source).toMatch(/export\s*\{\s*POST\s*\}\s*from '\.\.\/photo-scan\/route'/);
      return;
    }
    if (
      relative === 'app/api/invoices/extract/route.ts' ||
      relative === 'app/api/invoices/extract-v2/route.ts'
    ) {
      expect(source).toMatch(
        /import\s*\{\s*handleInvoiceExtract\s*\}\s*from '@\/lib\/invoices\/extract-handler'/,
      );
      const version = relative.includes('extract-v2') ? 'v2' : 'legacy';
      expect(source).toContain(`return handleInvoiceExtract(req, '${version}')`);
      const handler = readFileSync(path.join(WEB_ROOT, 'lib/invoices/extract-handler.ts'), 'utf8');
      expect(handler).toMatch(/from '@\/lib\/uploads\/server'/);
      expect(handler).toMatch(/await resolveUpload\(req,/);
      return;
    }
    if (
      relative === 'app/api/chat/attachments/route.ts' ||
      relative === 'app/api/mobile/chat/attachments/route.ts'
    ) {
      expect(source).toMatch(
        /import\s*\{\s*uploadChatAttachment\s*\}\s*from '@\/lib\/chat\/attachment-upload'/,
      );
      expect(source).toMatch(
        /return\s+(?:await\s+)?uploadChatAttachment\((req|request), session\)/,
      );
      const processor = readFileSync(path.join(WEB_ROOT, 'lib/chat/attachment-upload.ts'), 'utf8');
      expect(processor).toMatch(/from '@\/lib\/uploads\/server'/);
      expect(processor).toMatch(/await resolveUpload\(req,/);
      return;
    }
    expect(source).toMatch(/from '@\/lib\/uploads\//);
  });
});

/** Exhaustiveness: a new resource must get a ceiling, not fall back to a default. */
describe('resource coverage', () => {
  it('has a ceiling for every declared resource', () => {
    const resources: UploadResource[] = ['shelf-photo', 'invoice', 'chat-attachment'];
    for (const resource of resources) {
      expect(typeof UPLOAD_MAX_BYTES[resource]).toBe('number');
    }
    expect(Object.keys(UPLOAD_MAX_BYTES)).toHaveLength(resources.length);
  });
});
