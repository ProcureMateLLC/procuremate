import { describe, it, expect } from 'vitest';
import { unsubscribeHeaders } from '../resend';

/**
 * The producer half of one-click unsubscribe: which List-Unsubscribe header a
 * message gets. The key safety property is that ONLY recurring mail (an org id
 * present) emits `List-Unsubscribe-Post: One-Click` — transactional/critical mail
 * must never carry a one-click that silently flips a pref off.
 */
const APP = 'https://app.example.com';

describe('unsubscribeHeaders', () => {
  it('returns undefined when no public app URL is configured', () => {
    expect(unsubscribeHeaders(undefined, { orgId: 'o1', category: 'low_stock' })).toBeUndefined();
  });

  it('recurring mail (org id present) gets a one-click token + List-Unsubscribe-Post', () => {
    const h = unsubscribeHeaders(APP, { orgId: 'o1', category: 'low_stock' });
    expect(h).toBeDefined();
    expect(h!['List-Unsubscribe']).toMatch(
      /^<https:\/\/app\.example\.com\/api\/unsubscribe\?token=[^>]+>$/,
    );
    expect(h!['List-Unsubscribe-Post']).toBe('List-Unsubscribe=One-Click');
  });

  it('transactional mail (no org id) gets no unsubscribe header', () => {
    const h = unsubscribeHeaders(APP, undefined);
    expect(h).toBeUndefined();
  });

  it('a target without an org id gets no unsubscribe header', () => {
    const h = unsubscribeHeaders(APP, { category: 'daily_summary' });
    expect(h).toBeUndefined();
  });
});
