import { describe, it, expect } from 'vitest';
// `server-only` is aliased to an empty stub in vitest.config.ts so this
// server-only module's pure helpers are testable in the node runner.
import { isAllowedOrgUploadMime, ORG_UPLOADS_ALLOWED_MIME, orgUploadKey } from '../org-uploads';

describe('orgUploadKey', () => {
  it('builds the {org}/{user}/{resource}/{uuid}.{ext} convention', () => {
    const key = orgUploadKey({
      orgId: 'org-1',
      userId: 'user-1',
      resource: 'scans',
      mime: 'image/jpeg',
      uuid: 'abc',
    });
    expect(key).toBe('org-1/user-1/scans/abc.jpg');
  });

  it('keeps org + user as the first two segments (RLS keys off these)', () => {
    const key = orgUploadKey({
      orgId: 'ORG',
      userId: 'USER',
      resource: 'items',
      mime: 'image/png',
      uuid: 'u',
    });
    const segs = key.split('/');
    expect(segs[0]).toBe('ORG');
    expect(segs[1]).toBe('USER');
    expect(segs[2]).toBe('items');
  });

  it('maps mime to a file extension', () => {
    expect(
      orgUploadKey({
        orgId: 'o',
        userId: 'u',
        resource: 'scans',
        mime: 'image/webp',
        uuid: 'x',
      }).endsWith('.webp'),
    ).toBe(true);
    expect(
      orgUploadKey({
        orgId: 'o',
        userId: 'u',
        resource: 'scans',
        mime: 'image/heic',
        uuid: 'x',
      }).endsWith('.heic'),
    ).toBe(true);
  });

  it('generates a unique uuid segment when none is supplied', () => {
    const a = orgUploadKey({ orgId: 'o', userId: 'u', resource: 'scans', mime: 'image/jpeg' });
    const b = orgUploadKey({ orgId: 'o', userId: 'u', resource: 'scans', mime: 'image/jpeg' });
    expect(a).not.toBe(b);
  });
});

describe('isAllowedOrgUploadMime', () => {
  it('accepts the image allowlist and rejects everything else', () => {
    for (const m of ORG_UPLOADS_ALLOWED_MIME) expect(isAllowedOrgUploadMime(m)).toBe(true);
    expect(isAllowedOrgUploadMime('application/pdf')).toBe(false);
    expect(isAllowedOrgUploadMime('image/gif')).toBe(false);
    expect(isAllowedOrgUploadMime('text/html')).toBe(false);
  });
});
