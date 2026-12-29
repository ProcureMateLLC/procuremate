import { describe, expect, it } from 'vitest';
import { UPLOAD_RESOURCES } from '../resources';
import type { UploadResource } from '../limits';

const ORG = '11111111-1111-4111-8111-111111111111';
const OTHER_ORG = '22222222-2222-4222-8222-222222222222';
const USER = '33333333-3333-4333-8333-333333333333';

const ALL: UploadResource[] = ['shelf-photo', 'invoice', 'chat-attachment'];

describe('upload resource specs', () => {
  describe.each(ALL)('%s', (resource) => {
    const spec = UPLOAD_RESOURCES[resource];

    it('accepts a key it built itself', () => {
      // The round trip that matters: the sign step builds a key, the browser
      // hands it back, and the consuming route must recognize it as ours.
      const key = spec.buildKey({
        orgId: ORG,
        userId: USER,
        fileName: 'shelf photo.jpg',
        mime: 'image/jpeg',
      });
      expect(spec.ownsKey(key, ORG, USER)).toBe(true);
    });

    it('rejects that same key for a different org', () => {
      const key = spec.buildKey({
        orgId: ORG,
        userId: USER,
        fileName: 'shelf.jpg',
        mime: 'image/jpeg',
      });
      expect(spec.ownsKey(key, OTHER_ORG)).toBe(false);
    });

    it('rejects a key forged with a path-traversal escape', () => {
      const key = spec.buildKey({
        orgId: ORG,
        userId: USER,
        fileName: 'x.jpg',
        mime: 'image/jpeg',
      });
      expect(spec.ownsKey(`${key}/../../${OTHER_ORG}/secret.jpg`, ORG)).toBe(false);
    });

    it('rejects absolute, empty and null-byte keys', () => {
      expect(spec.ownsKey('', ORG)).toBe(false);
      expect(spec.ownsKey(`/${ORG}/x.jpg`, ORG)).toBe(false);
      expect(spec.ownsKey(`${ORG}/x\0.jpg`, ORG)).toBe(false);
      expect(spec.ownsKey(`${ORG}\\x.jpg`, ORG)).toBe(false);
    });

    it('rejects an over-long key', () => {
      expect(spec.ownsKey(`${ORG}/${'a'.repeat(600)}.jpg`, ORG)).toBe(false);
    });

    it('sanitizes the client-supplied filename out of the key', () => {
      // The filename is the ONLY client-controlled part of a key; it must not be
      // able to introduce separators or a traversal segment. A literal ".." left
      // inside a single filename segment is harmless — what matters is that no
      // SEGMENT is a traversal, and that the key we built still validates.
      const key = spec.buildKey({
        orgId: ORG,
        userId: USER,
        fileName: '../../etc/passwd.jpg',
        mime: 'image/jpeg',
      });
      expect(key.split('/')).not.toContain('..');
      expect(key).not.toContain('/etc/');
      expect(spec.ownsKey(key, ORG, USER)).toBe(true);
    });

    it('accepts a legitimate filename that merely contains dots', () => {
      const key = spec.buildKey({
        orgId: ORG,
        userId: USER,
        fileName: 'report..final.pdf',
        mime: 'application/pdf',
      });
      expect(spec.ownsKey(key, ORG, USER)).toBe(true);
    });

    it('never collides across two uploads of the same filename', () => {
      const args = { orgId: ORG, userId: USER, fileName: 'invoice.pdf', mime: 'image/jpeg' };
      expect(spec.buildKey(args)).not.toBe(spec.buildKey(args));
    });
  });

  it('does not let one org prefix-match another', () => {
    // `org/abc` must not satisfy a check for org `abc-extra` (or vice versa) —
    // a naive startsWith() comparison would let it.
    const spec = UPLOAD_RESOURCES.invoice;
    const key = spec.buildKey({
      orgId: ORG,
      userId: USER,
      fileName: 'f.pdf',
      mime: 'application/pdf',
    });
    expect(spec.ownsKey(key, `${ORG}-extra`)).toBe(false);
    expect(spec.ownsKey(key, ORG.slice(0, -1))).toBe(false);
  });

  it('keeps shelf photos in the RLS-enforced org-uploads bucket', () => {
    expect(UPLOAD_RESOURCES['shelf-photo'].bucket).toBe('org-uploads');
  });

  it('rejects another member’s chat attachment even within the same organization', () => {
    const spec = UPLOAD_RESOURCES['chat-attachment'];
    const key = spec.buildKey({
      orgId: ORG,
      userId: USER,
      fileName: 'private.pdf',
      mime: 'application/pdf',
    });
    expect(key.split('/')).toHaveLength(3); // Installed mobile builds require this wire shape.
    expect(spec.ownsKey(key, ORG, USER)).toBe(true);
    expect(spec.ownsKey(key, ORG, 'another-member')).toBe(false);
    expect(spec.ownsKey(key, ORG)).toBe(false);
  });

  it('places the org segment where each bucket’s existing convention expects it', () => {
    // org-uploads RLS reads foldername[1] (segment 0); the invoices and
    // chat-attachments writers both use an `org/{id}/` prefix.
    const photo = UPLOAD_RESOURCES['shelf-photo'].buildKey({
      orgId: ORG,
      userId: USER,
      fileName: 'a.jpg',
      mime: 'image/jpeg',
    });
    expect(photo.startsWith(`${ORG}/${USER}/scans/`)).toBe(true);

    for (const resource of ['invoice', 'chat-attachment'] as const) {
      const key = UPLOAD_RESOURCES[resource].buildKey({
        orgId: ORG,
        userId: USER,
        fileName: 'a.pdf',
        mime: 'application/pdf',
      });
      expect(key.startsWith(`org/${ORG}/`)).toBe(true);
    }
  });

  it('stores an unlisted mime under a bucket-allowed extension', () => {
    // org-uploads' allowed_mime_types excludes gif, which the scan routes accept.
    const key = UPLOAD_RESOURCES['shelf-photo'].buildKey({
      orgId: ORG,
      userId: USER,
      fileName: 'a.gif',
      mime: 'image/gif',
    });
    expect(key.endsWith('.jpg')).toBe(true);
  });
});
