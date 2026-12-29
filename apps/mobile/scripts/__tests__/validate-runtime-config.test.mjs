import assert from 'node:assert/strict';
import test from 'node:test';

import {
  mobileRuntimeVariableNames,
  validateMobileRuntimeEnvironment,
} from '../validate-runtime-config.mjs';

const validEnvironment = {
  EXPO_PUBLIC_API_BASE_URL: 'https://www.procuremateai.com',
  EXPO_PUBLIC_SUPABASE_ANON_KEY: 'public-client-key',
  EXPO_PUBLIC_SUPABASE_URL: 'https://mobile-ci.supabase.co',
};

test('accepts the exact Expo public runtime vocabulary over HTTPS', () => {
  assert.deepEqual(validateMobileRuntimeEnvironment(validEnvironment), []);
  assert.deepEqual(mobileRuntimeVariableNames, [
    'EXPO_PUBLIC_SUPABASE_URL',
    'EXPO_PUBLIC_SUPABASE_ANON_KEY',
    'EXPO_PUBLIC_API_BASE_URL',
  ]);
});

test('reports every missing Expo runtime value without reading another source', () => {
  assert.deepEqual(validateMobileRuntimeEnvironment({}), [
    'Missing required mobile runtime configuration: EXPO_PUBLIC_SUPABASE_URL, EXPO_PUBLIC_SUPABASE_ANON_KEY, EXPO_PUBLIC_API_BASE_URL',
  ]);
});

test('rejects malformed and non-HTTPS endpoint values', () => {
  assert.deepEqual(
    validateMobileRuntimeEnvironment({
      ...validEnvironment,
      EXPO_PUBLIC_API_BASE_URL: 'http://localhost:3000',
      EXPO_PUBLIC_SUPABASE_URL: 'not a URL',
    }),
    ['EXPO_PUBLIC_SUPABASE_URL must be a valid URL', 'EXPO_PUBLIC_API_BASE_URL must use HTTPS'],
  );
});
