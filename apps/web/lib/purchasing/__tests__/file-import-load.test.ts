import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SupabaseClient } from '@supabase/supabase-js';
import type { Database } from '@procuremate/shared-types';
import {
  importPurchaseFile,
  type ManualImportSource,
  type RetainedPurchaseFile,
} from '../file-import-load';

const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const scope = { organizationId: uuid(1), userId: uuid(2) };
const row = {
  id: 'bill',
  kind: 'purchase',
  date: '2025-02-28',
  supplier: 'Repair shop',
  currency: 'USD',
  exponent: '2',
  amountMinor: '100',
  relatedRecordId: '',
};
const mapping = {
  id: 'id',
  kind: 'kind',
  date: 'date',
  supplier: 'supplier',
  currency: 'currency',
  exponent: 'exponent',
  amountMinor: 'amountMinor',
  reference: null,
  description: null,
  category: null,
  relatedRecordId: 'relatedRecordId',
};
const receipt = (n = 3) => ({
  version: 1,
  invoiceId: uuid(n),
  state: 'confirmed',
  purchase: {
    version: 1,
    claimId: uuid(n + 1),
    evidenceId: uuid(n + 2),
    projectionId: uuid(n + 3),
    events: [{ lineId: 'record', eventId: uuid(n + 4) }],
  },
  allocationIds: [],
});
let file: RetainedPurchaseFile;
const source = {
  readAuthorized: vi.fn(),
  assertActive: vi.fn(),
} satisfies ManualImportSource;
const rpc = vi.fn();
const sb = { rpc } as unknown as Pick<SupabaseClient<Database>, 'rpc'>;
const input = () => ({
  fileId: uuid(90),
  expectedHash: createHash('sha256').update(file.bytes).digest('hex'),
  mapping,
  reviewed: true,
  decisions: [],
});
beforeEach(() => {
  vi.resetAllMocks();
  file = {
    ...scope,
    fileId: uuid(90),
    format: 'json',
    namespace: 'approved-expenses',
    bytes: Buffer.from(JSON.stringify([row])),
    ownAnalytics: true,
    ownPersonalization: false,
    mapping,
  };
  source.readAuthorized.mockImplementation(() => Promise.resolve(file));
  source.assertActive.mockResolvedValue(undefined);
  rpc.mockResolvedValue({ data: receipt(), error: null });
});
describe('manual import financial consumer (explicit P14 test double)', () => {
  it('reparses retained bytes and asks the protected transaction to confirm a retained record', async () => {
    const result = await importPurchaseFile(sb, scope, source, input());
    expect(result.state).toBe('complete');
    expect(rpc.mock.calls[0]?.[1]).toMatchObject({
      p_file: uuid(90),
      p_hash: input().expectedHash,
      p_record_id: 'bill',
      p_review: { distinctPurchase: false },
    });
    expect(rpc.mock.calls[0]?.[0]).toBe('confirm_purchase_file_record_v1');
    expect(rpc.mock.calls[0]?.[1]).not.toHaveProperty('p_input');
  });
  it.each(['organizationId', 'userId', 'fileId'] as const)(
    'rejects a mismatched retained-file %s',
    async (key) => {
      file[key] = uuid(99);
      await expect(importPurchaseFile(sb, scope, source, input())).rejects.toThrow('authorization');
      expect(rpc).not.toHaveBeenCalled();
    },
  );
  it('requires review, source rights and unchanged original bytes', async () => {
    await expect(
      importPurchaseFile(sb, scope, source, { ...input(), reviewed: false }),
    ).rejects.toThrow();
    await expect(
      importPurchaseFile(sb, scope, source, { ...input(), expectedHash: 'a'.repeat(64) }),
    ).rejects.toThrow('changed');
    file.ownAnalytics = false;
    await expect(importPurchaseFile(sb, scope, source, input())).rejects.toThrow('authorization');
    expect(rpc).not.toHaveBeenCalled();
  });
  it('stops on a duplicate candidate without acknowledging later rows', async () => {
    file.bytes = Buffer.from(JSON.stringify([row, { ...row, id: 'later' }]));
    rpc.mockResolvedValue({
      data: { version: 1, invoiceId: uuid(3), state: 'needs_review', candidates: [] },
      error: null,
    });
    const result = await importPurchaseFile(sb, scope, source, input());
    expect(result).toMatchObject({ state: 'needs_review', pendingRecordId: 'bill' });
    expect(rpc).toHaveBeenCalledTimes(1);
  });
  it('requires explicit original amendment references and does not guess one', async () => {
    file.bytes = Buffer.from(JSON.stringify([{ ...row, kind: 'credit', amountMinor: '-10' }]));
    expect(await importPurchaseFile(sb, scope, source, input())).toMatchObject({
      state: 'needs_review',
      pendingRecordId: 'bill',
    });
    expect(rpc).not.toHaveBeenCalled();
  });
  it('resolves an explicit earlier payment target without treating it as purchase spend', async () => {
    file.bytes = Buffer.from(
      JSON.stringify([row, { ...row, id: 'paid', kind: 'payment', relatedRecordId: 'bill' }]),
    );
    rpc
      .mockResolvedValueOnce({ data: receipt(3), error: null })
      .mockResolvedValueOnce({ data: receipt(20), error: null });
    expect((await importPurchaseFile(sb, scope, source, input())).state).toBe('complete');
    expect(rpc.mock.calls[1]?.[1]).toMatchObject({
      p_record_id: 'paid',
      p_review: { paymentTargetId: uuid(7) },
    });
  });
  it('refuses malformed receipts and does not acknowledge failed writes', async () => {
    rpc.mockResolvedValue({ data: { state: 'confirmed' }, error: null });
    await expect(importPurchaseFile(sb, scope, source, input())).rejects.toThrow();
  });
  it('retries after a lost transaction response through the same retained financial identity', async () => {
    rpc.mockResolvedValueOnce({ data: null, error: { code: '08006' } });
    await expect(importPurchaseFile(sb, scope, source, input())).rejects.toThrow(
      'Financial import failed',
    );
    expect((await importPurchaseFile(sb, scope, source, input())).state).toBe('complete');
    expect(rpc.mock.calls[0]).toEqual(rpc.mock.calls[1]);
  });
  it('checks revocation between records and stops without writing later records', async () => {
    file.bytes = Buffer.from(JSON.stringify([row, { ...row, id: 'later' }]));
    source.assertActive
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('source revoked'));
    await expect(importPurchaseFile(sb, scope, source, input())).rejects.toThrow('revoked');
    expect(rpc).toHaveBeenCalledTimes(1);
  });
});
