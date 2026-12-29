import type { SupportedStorage } from '@supabase/supabase-js';

import { discoverNewPkceFlowId, readPkceFlowIds, storageKeyForSupabaseUrl } from '../pkce-flow';

function storageWith(raw: string | null): SupportedStorage {
  return {
    getItem: () => Promise.resolve(raw),
    removeItem: () => Promise.resolve(),
    setItem: () => Promise.resolve(),
  };
}

it('derives the exact auth-js storage key from the configured project URL', () => {
  expect(storageKeyForSupabaseUrl('https://project.supabase.co')).toBe('sb-project-auth-token');
});

it('reads only valid flow ids from the auth-js verifier index', async () => {
  await expect(
    readPkceFlowIds(
      storageWith(JSON.stringify(['11111111111111111111111111111111', '../bad'])),
      'sb-project-auth-token',
    ),
  ).resolves.toEqual(['11111111111111111111111111111111']);
});

it('requires exactly one newly created auth-js flow', () => {
  expect(
    discoverNewPkceFlowId(
      ['11111111111111111111111111111111'],
      ['11111111111111111111111111111111', '22222222222222222222222222222222'],
    ),
  ).toBe('22222222222222222222222222222222');
  expect(() => discoverNewPkceFlowId([], [])).toThrow('Could not bind authentication request');
  expect(() =>
    discoverNewPkceFlowId(
      [],
      ['11111111111111111111111111111111', '22222222222222222222222222222222'],
    ),
  ).toThrow('Could not bind authentication request');
});
