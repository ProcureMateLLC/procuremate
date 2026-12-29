import { describe, expect, it, vi } from 'vitest';
import {
  buildDeletionCaseInput,
  eraseClaimedAuthIdentity,
  type DeletionAuthPort,
} from '../deletion-fulfilment';

const caseId = '11111111-1111-4111-8111-111111111111';
const userId = '22222222-2222-4222-8222-222222222222';
const input = {
  projectRef: 'isolated-test',
  caseId,
  userId,
  requestedAt: '2026-09-06T12:00:00.000Z',
  manifestSha256: 'a'.repeat(64),
  operatorRef: 'founder',
  retainUntil: '2026-12-06T12:00:00.000Z',
};
const ledger = {
  id: caseId,
  user_id: userId,
  requested_at: input.requestedAt,
  manifest_sha256: input.manifestSha256,
  operator_ref: input.operatorRef,
  retain_until: input.retainUntil,
  completed_steps: 4,
  status: 'processing',
};

function port(overrides: Partial<DeletionAuthPort> = {}): DeletionAuthPort {
  return {
    loadCase: vi.fn().mockResolvedValue(ledger),
    loadRequest: vi
      .fn()
      .mockResolvedValue({ status: 'processing', requested_at: input.requestedAt }),
    identityExists: vi.fn().mockResolvedValueOnce(true).mockResolvedValue(false),
    eraseIdentity: vi.fn().mockResolvedValue(undefined),
    recordAuthErasure: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}
const confirmation = `ERASE isolated-test ${caseId}`;

describe('account deletion operator', () => {
  it('requires explicit retention, manifest digest and one target', () => {
    expect(() => buildDeletionCaseInput({ ...input, retainUntil: undefined })).toThrow();
    expect(() => buildDeletionCaseInput({ ...input, manifestSha256: '' })).toThrow();
    expect(() => buildDeletionCaseInput({ ...input, userIds: [userId] })).toThrow();
    expect(buildDeletionCaseInput(input)).toEqual(input);
  });

  it('requires the exact case and project confirmation before any IO', async () => {
    const io = port();
    await expect(eraseClaimedAuthIdentity(input, 'yes', io)).rejects.toThrow(
      'exact project and case',
    );
    expect(io.loadCase).not.toHaveBeenCalled();
  });

  it.each([
    { ...ledger, user_id: '33333333-3333-4333-8333-333333333333' },
    { ...ledger, manifest_sha256: 'b'.repeat(64) },
    { ...ledger, requested_at: '2026-09-07T12:00:00Z' },
    { ...ledger, completed_steps: 3 },
    { ...ledger, completed_steps: 5 },
    { ...ledger, status: 'completed' },
  ])('refuses a rebound, unprepared or already-advanced case: %j', async (record) => {
    const io = port({ loadCase: vi.fn().mockResolvedValue(record) });
    await expect(eraseClaimedAuthIdentity(input, confirmation, io)).rejects.toThrow();
    expect(io.eraseIdentity).not.toHaveBeenCalled();
    expect(io.recordAuthErasure).not.toHaveBeenCalled();
  });

  it.each([
    null,
    { status: 'cancelled', requested_at: input.requestedAt },
    { status: 'pending', requested_at: input.requestedAt },
    { status: 'processing', requested_at: '2026-09-07T12:00:00Z' },
  ])(
    'refuses a missing, cancelled or replaced request while the identity exists',
    async (request) => {
      const io = port({ loadRequest: vi.fn().mockResolvedValue(request) });
      await expect(eraseClaimedAuthIdentity(input, confirmation, io)).rejects.toThrow(
        'claimed request',
      );
      expect(io.eraseIdentity).not.toHaveBeenCalled();
    },
  );

  it('erases only the ledger identity and verifies absence before recording', async () => {
    const io = port();
    await eraseClaimedAuthIdentity(input, confirmation, io);
    expect(io.eraseIdentity).toHaveBeenCalledExactlyOnceWith(userId);
    expect(io.identityExists).toHaveBeenCalledTimes(2);
    expect(io.recordAuthErasure).toHaveBeenCalledExactlyOnceWith(caseId, 'founder');
  });

  it('does not record a successful API response if identity verification fails', async () => {
    const io = port({ identityExists: vi.fn().mockResolvedValue(true) });
    await expect(eraseClaimedAuthIdentity(input, confirmation, io)).rejects.toThrow('still exists');
    expect(io.recordAuthErasure).not.toHaveBeenCalled();
  });

  it('leaves the case resumable after provider failure', async () => {
    const io = port({ eraseIdentity: vi.fn().mockRejectedValue(new Error('provider failed')) });
    await expect(eraseClaimedAuthIdentity(input, confirmation, io)).rejects.toThrow(
      'provider failed',
    );
    expect(io.recordAuthErasure).not.toHaveBeenCalled();
  });

  it('recovers a lost erase response using the durable case, without deleting again', async () => {
    const io = port({ identityExists: vi.fn().mockResolvedValue(false) });
    await eraseClaimedAuthIdentity(input, confirmation, io);
    expect(io.eraseIdentity).not.toHaveBeenCalled();
    expect(io.loadRequest).not.toHaveBeenCalled();
    expect(io.recordAuthErasure).toHaveBeenCalledExactlyOnceWith(caseId, 'founder');
  });

  it('does not interpret a failed identity lookup as absence', async () => {
    const io = port({ identityExists: vi.fn().mockRejectedValue(new Error('network failed')) });
    await expect(eraseClaimedAuthIdentity(input, confirmation, io)).rejects.toThrow(
      'network failed',
    );
    expect(io.eraseIdentity).not.toHaveBeenCalled();
    expect(io.recordAuthErasure).not.toHaveBeenCalled();
  });
});
