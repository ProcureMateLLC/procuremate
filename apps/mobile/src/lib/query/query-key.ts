import type { MobileBootstrap } from '@procuremate/shared-types';

export type MobileProductQueryScope = Readonly<{
  userId: string;
  organizationId: string;
}>;

export type ReadyMobileBootstrap = Extract<MobileBootstrap, { organization: object }>;

export const mobileProductQueryRootKey = ['mobile', 'product'] as const;

export function mobileProductQueryKey<const Segments extends readonly unknown[]>(
  scope: MobileProductQueryScope,
  ...segments: Segments
): readonly ['mobile', 'product', string, string, ...Segments] {
  return [...mobileProductQueryRootKey, scope.userId, scope.organizationId, ...segments];
}
