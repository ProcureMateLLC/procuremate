import { describe, it, expect, vi, beforeEach } from 'vitest';
const log = vi.hoisted(() => ({ info: vi.fn(), warn: vi.fn() }));
vi.mock('@/lib/logger', () => ({ logger: log }));
import { recordRestockMetric } from '../restock';

beforeEach(() => {
  vi.clearAllMocks();
});
describe('Restock operational observations', () => {
  it('keeps measured queue and review phases numeric without retaining source identities', () => {
    recordRestockMetric({
      stage: 'source_health',
      outcome: 'gap',
      durationMs: 7,
      queued: 2,
      failed: 1,
      pendingReview: 3,
      queueAgeMs: 500,
      reviewAgeMs: null,
      intakeToReadyMs: 20,
      reviewToCompleteMs: 100,
      sourceAgeMs: null,
    });
    expect(log.warn).toHaveBeenCalledExactlyOnceWith('restock_health_v1', {
      stage: 'source_health',
      outcome: 'gap',
      durationMs: 7,
      queued: 2,
      failed: 1,
      pendingReview: 3,
      queueAgeMs: 500,
      reviewAgeMs: null,
      intakeToReadyMs: 20,
      reviewToCompleteMs: 100,
      sourceAgeMs: null,
    });
    recordRestockMetric({
      stage: 'source_health',
      outcome: 'success',
      durationMs: 1,
      queueAgeMs: -1,
    });
    expect(log.info).not.toHaveBeenCalled();
  });
  it('drops every non-allowlisted source value, including generic error/message fields', () => {
    const input = {
      stage: 'gmail_capture' as const,
      outcome: 'gap' as const,
      durationMs: 100,
      rows: 2,
      sourceAgeMs: null,
      message: 'Secret invoice text',
      error: new Error('Bearer fixture'),
      mailbox: 'private@example.test',
      cursor: 'private-cursor',
      document: { body: 'private' },
    };
    recordRestockMetric(input);
    expect(log.warn).toHaveBeenCalledExactlyOnceWith('restock_health_v1', {
      stage: 'gmail_capture',
      outcome: 'gap',
      durationMs: 100,
      rows: 2,
      sourceAgeMs: null,
    });
  });
  it('keeps unknown freshness null and never emits invalid numeric or arbitrary outcome values', () => {
    recordRestockMetric({
      stage: 'spend_read',
      outcome: 'success',
      durationMs: 1,
      rows: 0,
      sourceAgeMs: null,
    });
    expect(log.info).toHaveBeenCalledWith(
      'restock_health_v1',
      expect.objectContaining({ sourceAgeMs: null }),
    );
    for (const durationMs of [NaN, -1, Infinity])
      recordRestockMetric({ stage: 'spend_read', outcome: 'success', durationMs });
    expect(log.info).toHaveBeenCalledOnce();
  });
  it('cannot turn a successful financial effect into failure when telemetry is unavailable', () => {
    log.info.mockImplementationOnce(() => {
      throw new Error('Log drain unavailable');
    });
    expect(() =>
      recordRestockMetric({ stage: 'purchase_post', outcome: 'success', durationMs: 1, rows: 1 }),
    ).not.toThrow();
  });
});
