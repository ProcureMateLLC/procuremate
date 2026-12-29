import { describe, expect, it } from 'vitest';
import type { SourceHealth } from '../processing';
import { sourceCaptureState } from '../health';

const source: SourceHealth[number] = {
  id: '00000000-0000-4000-8000-000000000001',
  provider: 'gmail',
  purpose: 'purchasing',
  status: 'active',
  pending: 0,
  review: 0,
  failed: 0,
  lastSuccessAt: '2026-10-28T09:00:00Z',
  sourceEffectiveAt: '2020-01-01T00:00:00Z',
  lastErrorCode: null,
  poll: {
    version: 'source-health-poll-v1',
    sampledAt: '2026-10-28T10:00:00Z',
    nextAttemptAt: '2026-10-28T09:15:00Z',
    leaseUntil: null,
    retryStopped: false,
  },
};
describe('actual source capture schedule', () => {
  it.each(['gmail', 'clover', 'square'] as const)(
    'qualifies missed %s capture without certifying source coverage',
    (provider) => {
      expect(sourceCaptureState({ ...source, provider })).toBe('overdue');
      expect(sourceCaptureState({ ...source, provider, lastSuccessAt: null })).toBe('pending');
    },
  );
  it('does not treat an old business date as an overdue capture or schedule file uploads', () => {
    expect(
      sourceCaptureState({
        ...source,
        poll: { ...source.poll!, nextAttemptAt: '2026-10-28T10:15:00Z' },
      }),
    ).toBe('scheduled');
    expect(sourceCaptureState({ ...source, provider: 'file' })).toBe('manual');
  });
  it.each(['paused', 'needs_reauth', 'pending', 'disconnected', 'revocation_pending'] as const)(
    'keeps %s separate from active capture lateness',
    (status) => {
      expect(sourceCaptureState({ ...source, status })).toBe('inactive');
    },
  );
  it('keeps missing timing unknown instead of inventing a freshness interval', () => {
    expect(sourceCaptureState({ ...source, poll: undefined })).toBe('unknown');
    expect(sourceCaptureState({ ...source, poll: null })).toBe('unknown');
    expect(sourceCaptureState({ ...source, poll: { ...source.poll!, nextAttemptAt: null } })).toBe(
      'unknown',
    );
  });
  it('distinguishes a live last attempt from exhausted recovery, using the server clock', () => {
    const lastAttempt = {
      ...source,
      poll: { ...source.poll!, retryStopped: true, leaseUntil: '2026-10-28T10:00:01Z' },
    };
    expect(sourceCaptureState(lastAttempt)).toBe('running');
    expect(
      sourceCaptureState({
        ...lastAttempt,
        poll: { ...lastAttempt.poll, leaseUntil: '2026-10-28T10:00:00Z' },
      }),
    ).toBe('stopped');
    expect(
      sourceCaptureState({
        ...source,
        lastErrorCode: 'provider_unavailable',
        poll: { ...source.poll!, nextAttemptAt: '2026-10-28T10:15:00Z' },
      }),
    ).toBe('retry_scheduled');
  });
});
