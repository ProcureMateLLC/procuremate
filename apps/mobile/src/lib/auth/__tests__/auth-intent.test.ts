import type { SupportedStorage } from '@supabase/supabase-js';

import { createAuthIntentStore } from '../auth-intent';

function createMemoryStorage(): SupportedStorage {
  const values = new Map<string, string>();
  return {
    getItem: (key) => Promise.resolve(values.get(key) ?? null),
    removeItem: (key) => {
      values.delete(key);
      return Promise.resolve();
    },
    setItem: (key, value) => {
      values.set(key, value);
      return Promise.resolve();
    },
  };
}

const homeFlowId = '11111111111111111111111111111111';
const onboardingFlowId = '22222222222222222222222222222222';

it('keeps overlapping flow destinations separate and consumes each intent once', async () => {
  const intents = createAuthIntentStore(createMemoryStorage());
  await intents.saveFlowIntent(homeFlowId, {
    destination: 'home',
    restartTarget: 'sign_in',
  });
  await intents.saveFlowIntent(onboardingFlowId, {
    destination: 'onboarding',
    restartTarget: 'sign_up',
  });

  const onboarding = await intents.load({ flowId: onboardingFlowId });
  const home = await intents.load({ flowId: homeFlowId });

  expect(onboarding).toMatchObject({ destination: 'onboarding' });
  expect(home).toMatchObject({ destination: 'home' });
  expect(onboarding).not.toBeNull();
  await intents.consume(onboarding!);
  await expect(intents.load({ flowId: onboardingFlowId })).resolves.toBeNull();
  await expect(intents.load({ flowId: homeFlowId })).resolves.toMatchObject({
    destination: 'home',
  });
});

it('binds an email callback local intent to the exact auth-js flow id', async () => {
  const intents = createAuthIntentStore(createMemoryStorage(), {
    getRandomValues: (bytes) => bytes.fill(0xab),
  });
  const intentId = await intents.createLocalIntent({
    destination: 'reset_password',
    restartTarget: 'recovery',
  });
  await intents.bindLocalIntent(intentId, onboardingFlowId);

  await expect(
    intents.load({ flowId: onboardingFlowId, localIntentId: intentId }),
  ).resolves.toMatchObject({
    destination: 'reset_password',
  });
  await expect(intents.load({ flowId: homeFlowId, localIntentId: intentId })).resolves.toBeNull();
  expect(intentId).toBe('abababababababababababababababab');
});

it('clears every pending authentication intent during session teardown', async () => {
  const intents = createAuthIntentStore(createMemoryStorage());
  await intents.saveFlowIntent(homeFlowId, {
    destination: 'home',
    restartTarget: 'sign_in',
  });
  await intents.saveFlowIntent(onboardingFlowId, {
    destination: 'onboarding',
    restartTarget: 'sign_up',
  });

  await intents.clearAll();

  await expect(intents.load({ flowId: homeFlowId })).resolves.toBeNull();
  await expect(intents.load({ flowId: onboardingFlowId })).resolves.toBeNull();
});

it('discards a provisional email intent when its auth flow cannot start', async () => {
  const intents = createAuthIntentStore(createMemoryStorage(), {
    getRandomValues: (bytes) => bytes.fill(0xcd),
  });
  const intentId = await intents.createLocalIntent({
    destination: 'onboarding',
    restartTarget: 'sign_up',
  });

  await intents.discardLocalIntent(intentId);

  await expect(intents.bindLocalIntent(intentId, onboardingFlowId)).rejects.toThrow(
    'Authentication intent is no longer available',
  );
});

it('discards a native OAuth intent when its browser flow is cancelled', async () => {
  const intents = createAuthIntentStore(createMemoryStorage());
  await intents.saveFlowIntent(homeFlowId, {
    destination: 'home',
    restartTarget: 'sign_in',
  });

  await intents.discardFlowIntent(homeFlowId);

  await expect(intents.load({ flowId: homeFlowId })).resolves.toBeNull();
});
