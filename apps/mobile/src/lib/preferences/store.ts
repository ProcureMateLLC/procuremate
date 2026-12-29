import { z } from 'zod';

import type { MobileProductQueryScope } from '../query/query-key';

const STORAGE_PREFIX = '@procuremate/preferences:v1';

const appPreferencesSchema = z
  .object({
    colorMode: z.enum(['system', 'light', 'dark']),
    reduceMotion: z.boolean(),
    textSize: z.enum(['default', 'large', 'extra_large']),
  })
  .strict();

export type AppPreferences = z.infer<typeof appPreferencesSchema>;

export const DEFAULT_APP_PREFERENCES: AppPreferences = {
  colorMode: 'light',
  reduceMotion: false,
  textSize: 'default',
};

export type PreferencesStorage = Readonly<{
  getItem: (key: string) => Promise<string | null>;
  removeItem: (key: string) => Promise<void>;
  setItem: (key: string, value: string) => Promise<void>;
}>;

export function createPreferencesStore(storage: PreferencesStorage) {
  return {
    async load(scope: MobileProductQueryScope): Promise<AppPreferences> {
      const key = preferencesKey(scope);
      const value = await storage.getItem(key);
      if (value === null) return DEFAULT_APP_PREFERENCES;
      try {
        const parsed = appPreferencesSchema.safeParse(JSON.parse(value));
        if (parsed.success) return parsed.data;
      } catch {
        // Corrupt local state is removed below and safe defaults are restored.
      }
      await storage.removeItem(key);
      return DEFAULT_APP_PREFERENCES;
    },
    async save(scope: MobileProductQueryScope, value: AppPreferences): Promise<void> {
      await storage.setItem(
        preferencesKey(scope),
        JSON.stringify(appPreferencesSchema.parse(value)),
      );
    },
    clear(scope: MobileProductQueryScope): Promise<void> {
      return storage.removeItem(preferencesKey(scope));
    },
  };
}

function preferencesKey(scope: MobileProductQueryScope): string {
  return `${STORAGE_PREFIX}:${encodeURIComponent(scope.userId)}:${encodeURIComponent(scope.organizationId)}`;
}
