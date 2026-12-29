import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { runMobileRequestCommand } from '@/lib/mobile/request-command-route';
import { approveRequests } from '@/lib/requests/commands';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return runMobileRequestCommand(request, context, {
    bodySchema: z.object({}).strict(),
    execute: async ({ client, requestId, session }) => {
      const receipt = await approveRequests(client, session, [requestId]);
      return {
        action: 'approve' as const,
        requestId,
        applied: receipt.applied,
        requested: receipt.requested,
        failed: receipt.failed,
      };
    },
    // A retry after a lost response finds the request already approved. That is
    // the outcome the caller asked for, so report it rather than "not open".
    replay: {
      command: 'approve',
      receipt: ({ requestId: id }) => ({
        action: 'approve' as const,
        requestId: id,
        applied: 1,
        requested: 1,
        failed: 0,
      }),
    },
  });
}
