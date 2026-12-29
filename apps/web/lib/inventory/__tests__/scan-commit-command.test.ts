import { describe, expect, it, vi } from 'vitest';

import { commitScanCount } from '../scan-commit-command';

const ROOM_ID = '11111111-1111-4111-8111-111111111111';
const ITEM_ID = '22222222-2222-4222-8222-222222222222';

describe('commitScanCount', () => {
  it('keeps stored count coverage out of the installed mobile receipt contract', async () => {
    const receipt = {
      commit_id: 'commit-1',
      room_id: ROOM_ID,
      line_count: 1,
      applied: [],
      replayed: false,
    };
    const rpc = vi.fn().mockResolvedValue({
      data: { ...receipt, counted_inventory_item_ids: [ITEM_ID] },
      error: null,
    });
    await expect(
      commitScanCount({ rpc } as never, {
        roomId: ROOM_ID,
        lines: [{ inventory_item_id: ITEM_ID, counted_quantity: 3 }],
        requestId: 'req-1',
      }),
    ).resolves.toEqual(receipt);
  });
  // The RPC's contract is exactly (item, count) per line. The optional PM-418
  // codes are the identifier capture's business and must never reach it.
  it('strips label codes off the lines before calling the RPC', async () => {
    const rpc = vi.fn().mockResolvedValue({ data: {}, error: null });

    await commitScanCount({ rpc } as never, {
      roomId: ROOM_ID,
      lines: [{ inventory_item_id: ITEM_ID, counted_quantity: 3, codes: ['012345678905'] }],
      requestId: 'req-1',
    });

    expect(rpc).toHaveBeenCalledWith('commit_scan_count', {
      p_room: ROOM_ID,
      p_request_id: 'req-1',
      p_lines: [{ inventory_item_id: ITEM_ID, counted_quantity: 3 }],
    });
  });
});
