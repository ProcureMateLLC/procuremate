import type { NextRequest } from 'next/server';
import { z } from 'zod';
import { runMobileRequestCommand } from '@/lib/mobile/request-command-route';
import { denyRequest } from '@/lib/requests/commands';

export const dynamic = 'force-dynamic';

const bodySchema = z.object({ reason: z.string().trim().min(1).max(500) }).strict();

export async function POST(request: NextRequest, context: { params: Promise<{ id: string }> }) {
  return runMobileRequestCommand(request, context, {
    bodySchema,
    execute: async ({ body, client, requestId, session }) => {
      await denyRequest(client, session, { requestId, reason: body.reason });
      return { action: 'decline' as const, requestId, denied: true as const };
    },
    replay: {
      command: 'decline',
      receipt: ({ requestId: id }) => ({
        action: 'decline' as const,
        requestId: id,
        denied: true as const,
      }),
    },
  });
}
