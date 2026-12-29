import type { SupportedStorage } from '@supabase/supabase-js';

import { createAuthIntentStore } from '../auth-intent';
import {
  AuthCallbackRestartError,
  createAuthCallbackCompleter,
  toAuthCallbackSystemPath,
} from '../callback';

jest.mock('../client', () => ({
  authClient: { auth: { exchangeCodeForSession: jest.fn() } },
}));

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

function setup() {
  const intents = createAuthIntentStore(createMemoryStorage());
  const exchange = jest.fn().mockResolvedValue({ error: null });
  const complete = createAuthCallbackCompleter({ exchange, intents });
  return { complete, exchange, intents };
}

it.each([
  'https://evil.example/auth/callback?code=secret&sb_flow_id=11111111111111111111111111111111',
  'https://www.procuremateai.com:443/auth/callback?code=secret&sb_flow_id=11111111111111111111111111111111',
  'https://user@www.procuremateai.com/auth/callback?code=secret&sb_flow_id=11111111111111111111111111111111',
  'procuremate://evil/callback?code=secret&sb_flow_id=11111111111111111111111111111111',
])('rejects an untrusted callback before intent lookup: %s', async (url) => {
  const { complete, exchange } = setup();
  await expect(complete(url)).rejects.toThrow('Untrusted authentication callback');
  expect(exchange).not.toHaveBeenCalled();
});

it.each([
  `procuremate://auth/callback?code=secret&sb_flow_id=${homeFlowId}`,
  `https://www.procuremateai.com/auth/callback?code=secret&sb_flow_id=${homeFlowId}`,
])('normalizes a trusted callback directly into the native auth route: %s', (url) => {
  expect(toAuthCallbackSystemPath(url)).toBe(`/auth/callback?code=secret&sb_flow_id=${homeFlowId}`);
});

it.each([
  `procuremate://auth/callback?code=secret&code=two&sb_flow_id=${homeFlowId}`,
  `https://evil.example/auth/callback?code=secret&sb_flow_id=${homeFlowId}`,
  `procuremate://inventory/item/11111111-1111-4111-8111-111111111111`,
])('does not normalize malformed, untrusted, or product URLs: %s', (url) => {
  expect(toAuthCallbackSystemPath(url)).toBeNull();
});

it.each([
  `procuremate://auth/callback?code=secret&flow=home&sb_flow_id=${homeFlowId}`,
  `procuremate://auth/callback?code=secret&next=%2Freset-password&sb_flow_id=${homeFlowId}`,
  `procuremate://auth/callback?code=secret&sb-flow-id=${homeFlowId}`,
  `procuremate://auth/callback?code=secret&sb_flow_id=${homeFlowId}#fragment`,
  `procuremate://auth/callback?code=secret&code=second&sb_flow_id=${homeFlowId}`,
  'procuremate://auth/callback?code=secret',
])('rejects callback syntax other than exact auth-js keys: %s', async (url) => {
  const { complete, exchange } = setup();
  await expect(complete(url)).rejects.toThrow('Invalid authentication callback');
  expect(exchange).not.toHaveBeenCalled();
});

it('derives destination from the stored intent and passes the exact flow id to auth-js', async () => {
  const { complete, exchange, intents } = setup();
  await intents.saveFlowIntent(onboardingFlowId, {
    destination: 'onboarding',
    restartTarget: 'sign_up',
  });

  await expect(
    complete(`procuremate://auth/callback?code=oauth-code&sb_flow_id=${onboardingFlowId}`),
  ).resolves.toEqual({ destination: 'onboarding' });
  expect(exchange).toHaveBeenCalledWith('oauth-code', { flowId: onboardingFlowId });
});

it('rejects a mutated email flow id without exchanging or changing destination', async () => {
  const { complete, exchange, intents } = setup();
  const intentId = await intents.createLocalIntent({
    destination: 'reset_password',
    restartTarget: 'recovery',
  });
  await intents.bindLocalIntent(intentId, homeFlowId);

  await expect(
    complete(
      `https://www.procuremateai.com/auth/callback?code=recovery-code&sb_flow_id=${onboardingFlowId}&pm_intent=${intentId}`,
    ),
  ).rejects.toThrow('Authentication request is no longer available');
  expect(exchange).not.toHaveBeenCalled();
});

it('shares only the in-flight completion and rejects replay after the intent is consumed', async () => {
  const { complete, exchange, intents } = setup();
  let finishExchange: (() => void) | undefined;
  let markExchangeStarted: (() => void) | undefined;
  const exchangeStarted = new Promise<void>((resolve) => {
    markExchangeStarted = resolve;
  });
  exchange.mockImplementation(
    () =>
      new Promise((resolve) => {
        markExchangeStarted?.();
        finishExchange = () => resolve({ error: null });
      }),
  );
  await intents.saveFlowIntent(homeFlowId, {
    destination: 'home',
    restartTarget: 'sign_in',
  });
  const url = `procuremate://auth/callback?code=one-time-code&sb_flow_id=${homeFlowId}`;

  const first = complete(url);
  const duplicate = complete(url);
  await exchangeStarted;
  expect(exchange).toHaveBeenCalledTimes(1);
  finishExchange?.();
  await expect(Promise.all([first, duplicate])).resolves.toEqual([
    { destination: 'home' },
    { destination: 'home' },
  ]);
  await expect(complete(url)).rejects.toThrow('Authentication request is no longer available');
  expect(exchange).toHaveBeenCalledTimes(1);
});

it('consumes the intent when exchange throws and points back to the originating surface', async () => {
  const { complete, exchange, intents } = setup();
  exchange.mockRejectedValue(new Error('network unavailable'));
  await intents.saveFlowIntent(onboardingFlowId, {
    destination: 'onboarding',
    restartTarget: 'sign_up',
  });
  const url = `procuremate://auth/callback?code=failed-code&sb_flow_id=${onboardingFlowId}`;

  await expect(complete(url)).rejects.toMatchObject({
    restartTarget: 'sign_up',
  });
  await expect(complete(url)).rejects.toBeInstanceOf(AuthCallbackRestartError);
  expect(exchange).toHaveBeenCalledTimes(1);
});

it('consumes the intent on exchange failure and requires restarting the originating surface', async () => {
  const { complete, exchange, intents } = setup();
  exchange.mockResolvedValue({ error: new Error('invalid verifier') });
  await intents.saveFlowIntent(onboardingFlowId, {
    destination: 'onboarding',
    restartTarget: 'sign_up',
  });
  const url = `procuremate://auth/callback?code=failed-code&sb_flow_id=${onboardingFlowId}`;

  await expect(complete(url)).rejects.toMatchObject({
    restartTarget: 'sign_up',
  });
  await expect(complete(url)).rejects.toBeInstanceOf(AuthCallbackRestartError);
  expect(exchange).toHaveBeenCalledTimes(1);
});
