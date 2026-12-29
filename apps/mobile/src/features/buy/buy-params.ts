import type { MobileBuyFilter } from '@procuremate/shared-types';
import type { ImperativeRouter } from 'expo-router';

export type BuyParams = Readonly<{ tab: MobileBuyFilter | null }>;

const buyTabs = new Set<MobileBuyFilter>(['buy', 'move', 'orders']);

export function parseBuyParams(
  value: Record<string, string | string[] | undefined>,
): BuyParams | null {
  if (Object.keys(value).some((key) => key !== 'tab')) return null;
  if (value.tab === undefined) return { tab: null };
  if (Array.isArray(value.tab) || !buyTabs.has(value.tab as MobileBuyFilter)) return null;
  return { tab: value.tab as MobileBuyFilter };
}

export function replaceBuyParams(
  router: Pick<ImperativeRouter, 'replace'>,
  tab: MobileBuyFilter,
): void {
  router.replace({ pathname: '/buy', params: { tab } });
}
