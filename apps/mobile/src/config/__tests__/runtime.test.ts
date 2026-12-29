import { readRuntimeConfig } from '../runtime';

const requiredEnv = {
  EXPO_PUBLIC_SUPABASE_URL: 'https://example.supabase.co',
  EXPO_PUBLIC_SUPABASE_ANON_KEY: 'anon-key',
};

it('accepts a localhost API origin in explicit development mode', () => {
  expect(
    readRuntimeConfig(
      {
        ...requiredEnv,
        EXPO_PUBLIC_API_BASE_URL: 'http://localhost:3000',
      },
      { isDevelopment: true },
    ),
  ).toMatchObject({ EXPO_PUBLIC_API_BASE_URL: 'http://localhost:3000' });
});

it('accepts a private LAN API origin in explicit development mode', () => {
  expect(
    readRuntimeConfig(
      {
        ...requiredEnv,
        EXPO_PUBLIC_API_BASE_URL: 'http://192.168.1.24:3000',
      },
      { isDevelopment: true },
    ),
  ).toMatchObject({ EXPO_PUBLIC_API_BASE_URL: 'http://192.168.1.24:3000' });
});

it('rejects a public HTTP API origin in explicit development mode', () => {
  expect(() =>
    readRuntimeConfig(
      {
        ...requiredEnv,
        EXPO_PUBLIC_API_BASE_URL: 'http://www.procuremateai.com',
      },
      { isDevelopment: true },
    ),
  ).toThrow('EXPO_PUBLIC_API_BASE_URL must use HTTPS');
});

it('rejects an HTTP API origin by default', () => {
  expect(() =>
    readRuntimeConfig({
      ...requiredEnv,
      EXPO_PUBLIC_API_BASE_URL: 'http://www.procuremateai.com',
    }),
  ).toThrow('EXPO_PUBLIC_API_BASE_URL must use HTTPS');
});
