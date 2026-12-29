import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { runMobileRequestCommand } from '@/lib/mobile/request-command-route';
import { sendRequests } from '@/lib/requests/commands';

export const dynamic = 'force-dynamic';

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return runMobileRequestCommand(request, context, {
    bodySchema: z.object({}).strict(),
    execute: async ({ client, requestId, session }) => {
      const receipt = await sendRequests(client, session, [requestId]);
      return {
        action: 'send' as const,
        requestId,
        applied: receipt.applied,
        requested: receipt.requested,
        failed: receipt.failed,
      };
    },
    replay: {
      command: 'send',
      receipt: ({ requestId: id }) => ({
        action: 'send' as const,
        requestId: id,
        applied: 1,
        requested: 1,
        failed: 0,
      }),
    },
  });
}
