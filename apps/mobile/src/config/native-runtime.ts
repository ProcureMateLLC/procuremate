import Constants from 'expo-constants';

import { readRuntimeConfig, type RuntimeConfig } from './runtime';

const defaultApiBaseUrl = 'https://www.procuremateai.com';

function readExtraString(extra: Record<string, unknown> | undefined, key: string) {
  const value = extra?.[key];

  return typeof value === 'string' ? value : undefined;
}

export function readNativeRuntimeConfig(): RuntimeConfig {
  const extra = Constants.expoConfig?.extra;

  return readRuntimeConfig(
    {
      EXPO_PUBLIC_API_BASE_URL: readExtraString(extra, 'apiBaseUrl') ?? defaultApiBaseUrl,
      EXPO_PUBLIC_SUPABASE_URL: readExtraString(extra, 'supabaseUrl'),
      EXPO_PUBLIC_SUPABASE_ANON_KEY: readExtraString(extra, 'supabaseAnonKey'),
    },
    { isDevelopment: __DEV__ },
  );
}
