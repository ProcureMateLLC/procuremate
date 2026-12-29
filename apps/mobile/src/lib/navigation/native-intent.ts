import AsyncStorage from '@react-native-async-storage/async-storage';
import type { Href } from 'expo-router';

import { toAuthCallbackSystemPath } from '../auth/callback';
import { parseMobileUrl } from './deep-link';
import { toRouterHref } from './destination';
import {
  createPendingNativeIntentStore,
  type PendingNativeIntentStore,
} from './pending-native-intent';

export type NativeIntentDeliveryMode = 'hold' | 'direct';

export function toLandedNativePath(url: string): string | null {
  const destination = parseMobileUrl(url);
  if (destination === null) return null;
  return routerHrefToPath(toRouterHref(destination));
}

export function routerHrefToPath(href: Href): string {
  if (typeof href === 'string') return href;
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(href.params ?? {})) {
    if (Array.isArray(value)) {
      for (const part of value) search.append(key, String(part));
    } else if (value !== undefined && value !== null) {
      search.append(key, String(value));
    }
  }
  return search.size === 0 ? href.pathname : `${href.pathname}?${search.toString()}`;
}

export class NativeIntentController {
  private deliveryMode: NativeIntentDeliveryMode = 'hold';

  constructor(
    private readonly store: PendingNativeIntentStore,
    private readonly resolveProductPath: (path: string) => string | null = toLandedNativePath,
  ) {}

  setDeliveryMode(mode: NativeIntentDeliveryMode): void {
    this.deliveryMode = mode;
  }

  async redirectSystemPath({
    path,
    initial,
  }: Readonly<{ path: string; initial: boolean }>): Promise<string | null> {
    try {
      // Reject malformed escapes before Expo Router's query decoder sees them.
      // Its current transitive decoder is affected by CVE-2026-45822.
      if (path.length > 8192) return initial ? '/' : null;
      decodeURI(path);
      const authPath = toAuthCallbackSystemPath(path);
      if (authPath !== null) return authPath;

      const target = this.resolveProductPath(path);
      if (target === null) return initial ? '/' : null;
      if (!initial && this.deliveryMode === 'direct') return target;

      await this.store.stage(path);
      return initial ? '/' : null;
    } catch {
      return initial ? '/' : null;
    }
  }
}

export const pendingNativeIntentStore = createPendingNativeIntentStore({
  now: Date.now,
  resolvePath: toLandedNativePath,
  storage: AsyncStorage,
});

export const nativeIntentController = new NativeIntentController(pendingNativeIntentStore);
