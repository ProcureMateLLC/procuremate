import { beforeEach, describe, expect, it, vi } from 'vitest';
const metrics = vi.hoisted(() => vi.fn());
vi.mock('@/lib/observability/restock', () => ({ recordRestockMetric: metrics }));
import {
  acceptSourcePage,
  acquireSourceLease,
  controlSource,
  loadSourceHealth,
  type SourceLease,
} from '../processing';

vi.mock('server-only', () => ({}));
const id = '00000000-0000-4000-8000-000000000001';
const lease: SourceLease = {
  connectionId: id,
  organizationId: id,
  provider: 'file',
  accountKey: 'files',
  token: id,
  generation: 1,
  status: 'active',
  checkpoint: {},
  checkpointVersion: 0,
  consent: {},
};
function client(data: unknown, error: { code: string } | null = null) {
  const rpc = vi.fn().mockResolvedValue({ data, error });
  return { rpc };
}
beforeEach(() => vi.clearAllMocks());
describe('source processing transport', () => {
  it('reads actual phase timing without treating source event age as provider delay', async () => {
    const source = {
      id,
      provider: 'file',
      purpose: 'purchasing',
      status: 'active',
      lastSuccessAt: '2026-10-28T10:00:00Z',
      sourceEffectiveAt: '2020-01-01T00:00:00Z',
      lastErrorCode: null,
      pending: 1,
      review: 2,
      failed: 0,
      poll: {
        version: 'source-health-poll-v1',
        sampledAt: '2026-10-28T10:10:00Z',
        nextAttemptAt: '2026-10-28T10:15:00Z',
        leaseUntil: null,
        retryStopped: false,
      },
      timing: {
        version: 'source-health-timing-v1',
        sampledAt: '2026-10-28T10:10:00Z',
        oldestPendingAt: '2026-10-28T10:09:00Z',
        oldestReviewAt: '2026-10-28T10:05:00Z',
        unmeasuredReview: 1,
        latestCompletedAt: '2026-10-28T10:08:00Z',
        intakeToReadyMs: 100,
        reviewToCompleteMs: 1000,
      },
    };
    const sb = client([source]);
    await expect(loadSourceHealth(sb)).resolves.toEqual([source]);
    expect(sb.rpc).toHaveBeenCalledWith('source_health_v3');
    expect(metrics).toHaveBeenCalledWith(
      expect.objectContaining({
        stage: 'source_health',
        rows: 1,
        pendingReview: 2,
        queued: 1,
        failed: 0,
        queueAgeMs: 60_000,
        reviewAgeMs: null,
        intakeToReadyMs: 100,
        reviewToCompleteMs: 1000,
        sourceAgeMs: null,
      }),
    );
    expect(JSON.stringify(metrics.mock.calls)).not.toContain(id);
    expect(JSON.stringify(metrics.mock.calls)).not.toContain('2020-01-01');
    await expect(
      loadSourceHealth(client([{ ...source, poll: { ...source.poll, nextAttemptAt: 'unknown' } }])),
    ).rejects.toMatchObject({ code: 'unavailable' });
    await expect(
      loadSourceHealth(client([{ ...source, poll: { ...source.poll, leaseToken: 'private' } }])),
    ).rejects.toMatchObject({ code: 'unavailable' });
  });
  it('keeps a failed health query distinct from no connected sources', async () => {
    await expect(loadSourceHealth(client(null, { code: '42P01' }))).rejects.toMatchObject({
      code: 'unavailable',
    });
    await expect(loadSourceHealth(client([]))).resolves.toEqual([]);
    await expect(loadSourceHealth(client([{ id }]))).rejects.toMatchObject({ code: 'unavailable' });
    expect(metrics).toHaveBeenCalledWith(
      expect.objectContaining({ stage: 'source_health', outcome: 'unavailable' }),
    );
    expect(JSON.stringify(metrics.mock.calls)).not.toContain('42P01');
  });
  it('rejects tenant/status injection before a source mutation', async () => {
    const sb = client(null);
    await expect(controlSource(sb, id, { action: 'resume', organizationId: id })).rejects.toThrow();
    expect(sb.rpc).not.toHaveBeenCalled();
    await expect(
      controlSource(client(null, { code: '42501' }), id, { action: 'pause' }),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });
  it('validates the returned connection/provider binding', async () => {
    await expect(acquireSourceLease(client(null), id, 'file')).resolves.toBeNull();
    await expect(
      acquireSourceLease(client({ ...lease, provider: 'gmail' }), id, 'file'),
    ).rejects.toMatchObject({ code: 'unavailable' });
    await expect(acquireSourceLease(client(lease), id, 'file')).resolves.toEqual(lease);
  });
  it('submits checkpoint and retained objects in one RPC and validates its acknowledgment', async () => {
    const objects = [
      {
        objectId: 'a',
        revision: 'r1',
        deliveryId: 'webhook',
        effectiveAt: null,
        payload: { data: 'untrusted' },
      },
    ];
    const sb = client({ version: 1, intakeIds: [id], checkpointVersion: 1 });
    await expect(acceptSourcePage(sb, lease, { cursor: 'next' }, objects)).resolves.toMatchObject({
      checkpointVersion: 1,
    });
    expect(sb.rpc).toHaveBeenCalledExactlyOnceWith('source_accept_page_v1', {
      p_connection: id,
      p_token: id,
      p_version: 0,
      p_next: { cursor: 'next' },
      p_objects: objects,
    });
    await expect(
      acceptSourcePage(
        client({ version: 1, intakeIds: [], checkpointVersion: 1 }),
        lease,
        {},
        objects,
      ),
    ).rejects.toMatchObject({ code: 'unavailable' });
    await expect(
      acceptSourcePage(sb, { ...lease, status: 'revocation_pending' }, {}, objects),
    ).rejects.toMatchObject({ code: 'forbidden' });
  });
});
