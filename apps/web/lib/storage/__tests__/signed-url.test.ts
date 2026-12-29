import { describe, expect, it } from 'vitest';
import { objectPathFromSignedUrl } from '../signed-url';

describe('objectPathFromSignedUrl', () => {
  it('recovers the object path from a stored signed URL', () => {
    expect(
      objectPathFromSignedUrl(
        'https://abc.supabase.co/storage/v1/object/sign/snapshots/org/o1/cam-1/17-a.jpg?token=xyz',
        'snapshots',
      ),
    ).toBe('org/o1/cam-1/17-a.jpg');
  });

  it('decodes percent-encoded path segments', () => {
    expect(
      objectPathFromSignedUrl(
        'https://abc.supabase.co/storage/v1/object/sign/snapshots/org/o1/cam%201/frame.jpg?token=xyz',
        'snapshots',
      ),
    ).toBe('org/o1/cam 1/frame.jpg');
  });

  it('returns null for the wrong bucket, a non-signed URL, or garbage', () => {
    const signed =
      'https://abc.supabase.co/storage/v1/object/sign/snapshots/org/o1/cam-1/17.jpg?token=xyz';
    expect(objectPathFromSignedUrl(signed, 'org-uploads')).toBeNull();
    expect(
      objectPathFromSignedUrl(
        'https://abc.supabase.co/storage/v1/object/public/snapshots/org/o1/f.jpg',
        'snapshots',
      ),
    ).toBeNull();
    expect(objectPathFromSignedUrl('not a url', 'snapshots')).toBeNull();
    expect(
      objectPathFromSignedUrl(
        'https://abc.supabase.co/storage/v1/object/sign/snapshots/',
        'snapshots',
      ),
    ).toBeNull();
  });
});
