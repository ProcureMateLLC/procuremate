import type { MobileWebDestination } from '@procuremate/shared-types';
import { z } from 'zod';

import { openSignedWebHandoff } from '../device/browser';
import { apiRequest } from './client';

const handoffResponseSchema = z.object({ url: z.string().url() }).strict();

export function createWebHandoff({
  openUrl,
  requestSignedUrl,
}: Readonly<{
  openUrl: (url: string) => Promise<void>;
  requestSignedUrl: (destination: MobileWebDestination) => Promise<string>;
}>) {
  return {
    async open(destination: MobileWebDestination) {
      const url = await requestSignedUrl(destination);
      await openUrl(url);
    },
  };
}

// No destination is record-scoped any more — the invoice pages that were the
// only ones taking a resourceId are gone, and the server now refuses a handoff
// that carries one. Sending it would just get the request rejected.
export const mobileWebHandoff = createWebHandoff({
  openUrl: openSignedWebHandoff,
  requestSignedUrl: async (destination) => {
    const params = new URLSearchParams({ destination });
    const response = await apiRequest(
      `/api/mobile/web-handoff?${params.toString()}`,
      handoffResponseSchema,
    );
    return response.url;
  },
});
