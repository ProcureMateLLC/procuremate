import { describe, it, expect } from 'vitest';
import { partitionSuppressed } from '@/lib/email/suppression';

describe('email/suppression', () => {
  it('lets everyone through when nothing is suppressed', () => {
    const split = partitionSuppressed(['a@x.test', 'b@x.test'], new Set());
    expect(split.deliverable).toEqual(['a@x.test', 'b@x.test']);
    expect(split.blocked).toEqual([]);
  });

  it('blocks a suppressed address and keeps the rest', () => {
    const split = partitionSuppressed(
      ['keep@x.test', 'bounced@x.test', 'also@x.test'],
      new Set(['bounced@x.test']),
    );
    expect(split.deliverable).toEqual(['keep@x.test', 'also@x.test']);
    expect(split.blocked).toEqual(['bounced@x.test']);
  });

  // Addresses reach us from Stripe customers, users.email, and webhook payloads
  // with no shared normalization, so a case difference must not defeat the list.
  it('matches case-insensitively and ignores surrounding whitespace', () => {
    const split = partitionSuppressed(
      ['  Bounced@X.test ', 'FINE@x.test'],
      new Set(['bounced@x.test']),
    );
    expect(split.blocked).toEqual(['  Bounced@X.test ']);
    expect(split.deliverable).toEqual(['FINE@x.test']);
  });

  it('reports everyone blocked when the whole list is suppressed', () => {
    const split = partitionSuppressed(['a@x.test'], new Set(['a@x.test']));
    expect(split.deliverable).toEqual([]);
    expect(split.blocked).toEqual(['a@x.test']);
  });

  it('handles an empty recipient list', () => {
    expect(partitionSuppressed([], new Set(['a@x.test']))).toEqual({
      deliverable: [],
      blocked: [],
    });
  });
});
