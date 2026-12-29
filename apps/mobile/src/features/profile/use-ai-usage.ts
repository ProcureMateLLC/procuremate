import { useQuery } from '@tanstack/react-query';

import { loadAiUsage } from '../../lib/api/ai-usage';
import { mobileProductQueryKey, type ReadyMobileBootstrap } from '../../lib/query/query-key';

export function useAiUsage(bootstrap: ReadyMobileBootstrap, enabled = true) {
  return useQuery({
    queryKey: mobileProductQueryKey(
      { userId: bootstrap.user.id, organizationId: bootstrap.organization.id },
      'ai-usage',
    ),
    queryFn: ({ signal }) => loadAiUsage({ signal }),
    enabled,
  });
}
