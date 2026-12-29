import { readNativeRuntimeConfig } from '../native-runtime';

jest.mock('expo-constants', () => ({
  __esModule: true,
  default: {
    expoConfig: {
      extra: {
        apiBaseUrl: 'https://www.procuremateai.com',
        supabaseUrl: 'https://example.supabase.co',
        supabaseAnonKey: 'anon-key',
      },
    },
  },
}));

it('validates runtime values from the Expo native config', () => {
  expect(readNativeRuntimeConfig()).toEqual({
    EXPO_PUBLIC_API_BASE_URL: 'https://www.procuremateai.com',
    EXPO_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
    EXPO_PUBLIC_SUPABASE_ANON_KEY: 'anon-key',
  });
});
