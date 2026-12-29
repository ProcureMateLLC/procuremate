import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import { retainPurchaseFile, stageRetainedPurchaseFile } from '../purchase-files';

vi.mock('server-only', () => ({}));
const id = '00000000-0000-4000-8000-000000000001';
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
  relatedRecordId: null,
};
const content =
  '[{"id":"bill","kind":"purchase","date":"2025-02-28","supplier":"Repairs","currency":"USD","exponent":"2","amountMinor":"1234"}]';
const hash = createHash('sha256').update(content).digest('hex');
const payload = {
  content,
  format: 'json',
  mapping,
  namespace: 'repairs',
  uploadedBy: id,
  fileHash: hash,
};
const lease = {
  connectionId: id,
  organizationId: id,
  provider: 'file',
  accountKey: 'repairs',
  token: id,
  generation: 1,
  status: 'active',
  checkpoint: {},
  checkpointVersion: 0,
  consent: {},
};
describe('retained purchase source consumer', () => {
  it('parses the stored original and stages it through the real parser without calling a financial writer', async () => {
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({ data: lease, error: null })
      .mockResolvedValueOnce({ data: { fileId: id, payload, document: null }, error: null })
      .mockResolvedValue({ data: null, error: null });
    await stageRetainedPurchaseFile({ rpc }, id, id);
    expect(rpc.mock.calls.map((call) => call[0] as unknown)).toEqual([
      'source_worker_lease_v1',
      'claim_purchase_file_v1',
      'stage_purchase_file_v1',
      'source_worker_release_v1',
    ]);
    expect(rpc.mock.calls[2]?.[1]).toMatchObject({
      p_file: id,
      p_hash: hash,
      p_document: { ready: true, records: [{ id: 'bill', amountMinor: '1234', exponent: 2 }] },
    });
  });
  it('does not stage a substituted retained file or hash', async () => {
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({ data: lease, error: null })
      .mockResolvedValueOnce({
        data: { fileId: id, payload: { ...payload, content: content + ' ' }, document: null },
        error: null,
      })
      .mockResolvedValue({ data: null, error: null });
    await expect(stageRetainedPurchaseFile({ rpc }, id, id)).rejects.toMatchObject({
      code: 'conflict',
    });
    expect(rpc.mock.calls.map((call) => call[0] as unknown)).not.toContain(
      'stage_purchase_file_v1',
    );
    expect(rpc.mock.calls.at(-1)?.[0]).toBe('source_worker_release_v1');
    expect(rpc).toHaveBeenCalledWith('source_fail_v1', {
      p_connection: id,
      p_token: id,
      p_intake: id,
      p_code: 'invalid_source',
    });
  });
  it('retains a failed stage for bounded retry instead of acknowledging the file', async () => {
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({ data: lease, error: null })
      .mockResolvedValueOnce({ data: { fileId: id, payload, document: null }, error: null })
      .mockResolvedValueOnce({ data: null, error: { code: '08006' } })
      .mockResolvedValue({ data: null, error: null });
    await expect(stageRetainedPurchaseFile({ rpc }, id, id)).rejects.toMatchObject({
      code: 'unavailable',
    });
    expect(rpc).toHaveBeenCalledWith('source_fail_v1', {
      p_connection: id,
      p_token: id,
      p_intake: id,
      p_code: 'provider_unavailable',
    });
  });
  it('rechecks actual user ownership before invoking the privileged parser', async () => {
    const rpc = vi
      .fn()
      .mockResolvedValueOnce({
        data: { version: 1, fileId: id, connectionId: id, hash },
        error: null,
      })
      .mockResolvedValueOnce({ data: null, error: { code: '42501' } });
    const worker = { rpc: vi.fn() };
    await expect(
      retainPurchaseFile(
        { rpc },
        worker,
        { organizationId: id, userId: id },
        {
          content,
          format: 'json',
          mapping,
          namespace: 'repairs',
          sourceRights: true,
          ownPersonalization: false,
        },
      ),
    ).rejects.toMatchObject({ code: 'forbidden' });
    expect(worker.rpc).not.toHaveBeenCalled();
  });
  it('refuses fabricated tenant/financial input and unreviewable files before retention', async () => {
    const rpc = vi.fn();
    await expect(
      retainPurchaseFile(
        { rpc },
        { rpc },
        { organizationId: id, userId: id },
        {
          content,
          format: 'json',
          mapping,
          namespace: 'repairs',
          sourceRights: true,
          ownPersonalization: false,
          organizationId: id,
        },
      ),
    ).rejects.toThrow();
    expect(rpc).not.toHaveBeenCalled();
  });
});
