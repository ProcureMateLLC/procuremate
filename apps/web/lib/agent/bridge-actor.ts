import { canAdminister } from '@/lib/auth/permissions';
import { isWorkspaceRole } from '@/lib/team/roles';

export function canExchangeSetupAssertion(role: unknown): boolean {
  return isWorkspaceRole(role) && canAdminister(role);
}
