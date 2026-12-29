import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { runMobileRequestCommand } from '@/lib/mobile/request-command-route';
import { receiveRequest } from '@/lib/requests/commands';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({ receivedQuantity: z.number().int().min(0).max(100_000) }).strict();

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return runMobileRequestCommand(request, context, {
    bodySchema,
    execute: ({ body, client, requestId, session }) =>
      receiveRequest(client, session, {
        requestId,
        receivedQuantity: body.receivedQuantity,
      }),
    // A retry after a lost response finds the request already received. Report
    // the quantity that was actually recorded, not the one this attempt sent —
    // the first attempt is the one that counted.
    //
    // `transferId` is null on a replay because the stock move is not recorded on
    // the request row, so it cannot be re-derived. The field is nullable by
    // contract and no surface reads it; inventing an id would be worse.
    replay: {
      command: 'receive',
      receipt: ({ receivedQuantity, requestId: id }) => ({
        requestId: id,
        receivedQuantity: receivedQuantity ?? 0,
        transferId: null,
      }),
    },
  });
}
