import { describe, expect, it, vi } from 'vitest';

vi.mock('@/lib/logger', () => ({
  logger: { warn: vi.fn(), error: vi.fn() },
}));

import { logger } from '@/lib/logger';
import { captureScanCommitIdentifiers, captureScanIdentifiers } from '../capture-identifiers-load';

const ITEM = '11111111-1111-1111-1111-111111111111';
const OTHER_ITEM = '22222222-2222-2222-2222-222222222222';
const STOCK_ROW = '33333333-3333-3333-3333-333333333333';

interface FakeOptions {
  identifierRows?: { canonical_item_id: string; identifier_value: string }[];
  identifierReadError?: string;
  inventoryRows?: { id: string; canonical_item_id: string | null }[];
  rpcError?: string;
}

/** Just enough of the supabase client for the two capture reads + the write RPC. */
function fakeClient(options: FakeOptions = {}) {
  const rpcCalls: { fn: string; args: Record<string, unknown> }[] = [];
  const client = {
    from: (table: string) => ({
      select: () => ({
        in: () => {
          if (table === 'item_identifiers') {
            return Promise.resolve(
              options.identifierReadError !== undefined
                ? { data: null, error: { message: options.identifierReadError } }
                : { data: options.identifierRows ?? [], error: null },
            );
          }
          return Promise.resolve({ data: options.inventoryRows ?? [], error: null });
        },
      }),
    }),
    rpc: (fn: string, args: Record<string, unknown>) => {
      rpcCalls.push({ fn, args });
      return Promise.resolve(
        options.rpcError !== undefined
          ? { data: null, error: { message: options.rpcError } }
          : { data: 'id', error: null },
      );
    },
  };
  return { client: client as never, rpcCalls };
}

describe('captureScanIdentifiers', () => {
  it('appends each new code through the upsert_item_identifier RPC', async () => {
    const { client, rpcCalls } = fakeClient();
    await captureScanIdentifiers(client, {
      canonicalItemId: ITEM,
      codes: ['012345678905', 'HX-750-B2'],
    });
    expect(rpcCalls).toEqual([
      {
        fn: 'upsert_item_identifier',
        args: {
          p_canonical_item: ITEM,
          p_identifier_type: 'upc',
          p_raw_value: '012345678905',
          p_source: 'scan',
        },
      },
      {
        fn: 'upsert_item_identifier',
        args: {
          p_canonical_item: ITEM,
          p_identifier_type: 'mpn',
          p_raw_value: 'HX-750-B2',
          p_source: 'scan',
        },
      },
    ]);
  });

  it('writes nothing for stored or conflicting codes — a replay is a no-op', async () => {
    const { client, rpcCalls } = fakeClient({
      identifierRows: [
        { canonical_item_id: ITEM, identifier_value: '012345678905' },
        { canonical_item_id: OTHER_ITEM, identifier_value: '4006381333931' },
      ],
    });
    await captureScanIdentifiers(client, {
      canonicalItemId: ITEM,
      codes: ['012345678905', '4006381333931'],
    });
    expect(rpcCalls).toEqual([]);
    // The conflict is observable in the server log, never in the UI.
    expect(logger.warn).toHaveBeenCalledWith(
      'identifier capture: code already belongs to another item, skipped',
      expect.objectContaining({ existing_canonical_item_id: OTHER_ITEM }),
    );
  });

  it('skips entirely when no valid code was read', async () => {
    const { client, rpcCalls } = fakeClient();
    await captureScanIdentifiers(client, { canonicalItemId: ITEM, codes: ['best by 2027'] });
    expect(rpcCalls).toEqual([]);
  });

  it('never throws: a failed read only logs', async () => {
    const { client, rpcCalls } = fakeClient({ identifierReadError: 'boom' });
    await expect(
      captureScanIdentifiers(client, { canonicalItemId: ITEM, codes: ['012345678905'] }),
    ).resolves.toBeUndefined();
    expect(rpcCalls).toEqual([]);
  });

  it('never throws: a failed insert only logs', async () => {
    const { client } = fakeClient({ rpcError: 'forbidden: capability' });
    await expect(
      captureScanIdentifiers(client, { canonicalItemId: ITEM, codes: ['012345678905'] }),
    ).resolves.toBeUndefined();
    expect(logger.warn).toHaveBeenCalledWith(
      'identifier capture: insert failed',
      expect.objectContaining({ error: 'forbidden: capability' }),
    );
  });
});

describe('captureScanCommitIdentifiers', () => {
  it('resolves lines to their canonical items and captures per line', async () => {
    const { client, rpcCalls } = fakeClient({
      inventoryRows: [{ id: STOCK_ROW, canonical_item_id: ITEM }],
    });
    await captureScanCommitIdentifiers(client, [
      { inventory_item_id: STOCK_ROW, codes: ['012345678905'] },
    ]);
    expect(rpcCalls).toEqual([
      {
        fn: 'upsert_item_identifier',
        args: {
          p_canonical_item: ITEM,
          p_identifier_type: 'upc',
          p_raw_value: '012345678905',
          p_source: 'scan',
        },
      },
    ]);
  });

  it('skips lines without codes and rows without a canonical product key', async () => {
    const { client, rpcCalls } = fakeClient({
      inventoryRows: [{ id: STOCK_ROW, canonical_item_id: null }],
    });
    await captureScanCommitIdentifiers(client, [
      { inventory_item_id: STOCK_ROW, codes: ['012345678905'] },
      { inventory_item_id: OTHER_ITEM },
    ]);
    expect(rpcCalls).toEqual([]);
  });

  it('never throws even when the client itself blows up', async () => {
    const broken = {
      from: () => {
        throw new Error('no client');
      },
      rpc: () => Promise.resolve({ data: null, error: null }),
    } as never;
    await expect(
      captureScanCommitIdentifiers(broken, [
        { inventory_item_id: STOCK_ROW, codes: ['012345678905'] },
      ]),
    ).resolves.toBeUndefined();
  });
});
