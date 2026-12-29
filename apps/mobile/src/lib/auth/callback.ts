import {
  authIntentStore,
  type AuthCallbackDestination,
  type AuthIntentStore,
  type AuthRestartTarget,
} from './auth-intent';
import {
  AuthSessionEndingError,
  authStorageMutationMutex,
  type AuthMutationGuard,
  type AuthMutex,
} from './auth-mutex';
import { authClient } from './client';

export type { AuthCallbackDestination } from './auth-intent';

export type AuthCallbackResult = Readonly<{
  destination: AuthCallbackDestination;
}>;

type ParsedCallback = Readonly<{
  code: string;
  flowId: string;
  localIntentId?: string;
}>;

type CallbackCompleterDependencies = Readonly<{
  exchange: (
    code: string,
    options: Readonly<{ flowId: string }>,
  ) => Promise<Readonly<{ error: unknown | null }>>;
  intents: Pick<AuthIntentStore, 'consume' | 'load'>;
  storageMutation?: AuthMutex;
}>;

const trustedCallbackPatterns = [
  /^procuremate:\/\/auth\/callback(?:\?|$)/,
  /^https:\/\/www\.procuremateai\.com\/auth\/callback(?:\?|$)/,
] as const;
const flowIdPattern = /^[a-zA-Z0-9_-]{8,64}$/;
const localIntentPattern = /^[a-f0-9]{32}$/;

export class AuthCallbackRestartError extends Error {
  constructor(
    message: string,
    readonly restartTarget: AuthRestartTarget,
  ) {
    super(message);
    this.name = 'AuthCallbackRestartError';
  }
}

export function createAuthCallbackCompleter({
  exchange,
  intents,
  storageMutation = authStorageMutationMutex,
}: CallbackCompleterDependencies): (url: string) => Promise<AuthCallbackResult> {
  const inFlightByFlowId = new Map<string, Promise<AuthCallbackResult>>();

  return async (url: string): Promise<AuthCallbackResult> => {
    const parsed = parseAuthCallback(url);
    const pending = inFlightByFlowId.get(parsed.flowId);
    if (pending !== undefined) return pending;

    const completion = storageMutation.runMutationExclusive((guard) =>
      completeParsedCallback(parsed, exchange, intents, guard),
    );
    inFlightByFlowId.set(parsed.flowId, completion);
    void completion.then(
      () => inFlightByFlowId.delete(parsed.flowId),
      () => inFlightByFlowId.delete(parsed.flowId),
    );
    return completion;
  };
}

export const completeAuthCallback = createAuthCallbackCompleter({
  exchange: (code, options) => authClient.auth.exchangeCodeForSession(code, options),
  intents: authIntentStore,
});

export function toAuthCallbackSystemPath(url: string): string | null {
  try {
    parseAuthCallback(url);
    return `/auth/callback${new URL(url).search}`;
  } catch {
    return null;
  }
}

async function completeParsedCallback(
  parsed: ParsedCallback,
  exchange: CallbackCompleterDependencies['exchange'],
  intents: CallbackCompleterDependencies['intents'],
  guard: AuthMutationGuard,
): Promise<AuthCallbackResult> {
  const intent = await intents.load({
    flowId: parsed.flowId,
    localIntentId: parsed.localIntentId,
  });
  guard.assertCurrent();
  if (intent === null) {
    throw new AuthCallbackRestartError('Authentication request is no longer available', 'sign_in');
  }

  try {
    let error: unknown | null;
    try {
      ({ error } = await exchange(parsed.code, { flowId: parsed.flowId }));
      guard.assertCurrent();
    } catch (error) {
      if (error instanceof AuthSessionEndingError) throw error;
      throw new AuthCallbackRestartError(
        'Could not complete authentication. Start again.',
        intent.restartTarget,
      );
    }
    if (error !== null) {
      throw new AuthCallbackRestartError(
        'Could not complete authentication. Start again.',
        intent.restartTarget,
      );
    }
    guard.assertCurrent();
    return { destination: intent.destination };
  } finally {
    if (guard.isCurrent()) await intents.consume(intent);
  }
}

function parseAuthCallback(url: string): ParsedCallback {
  if (!trustedCallbackPatterns.some((pattern) => pattern.test(url))) {
    throw new Error('Untrusted authentication callback');
  }

  let callbackUrl: URL;
  try {
    callbackUrl = new URL(url);
  } catch {
    throw new Error('Untrusted authentication callback');
  }
  if (callbackUrl.hash !== '') throw new Error('Invalid authentication callback');

  const keys = [...callbackUrl.searchParams.keys()];
  if (
    keys.some((key) => key !== 'code' && key !== 'sb_flow_id' && key !== 'pm_intent') ||
    callbackUrl.searchParams.getAll('code').length !== 1 ||
    callbackUrl.searchParams.getAll('sb_flow_id').length !== 1 ||
    callbackUrl.searchParams.getAll('pm_intent').length > 1
  ) {
    throw new Error('Invalid authentication callback');
  }

  const code = callbackUrl.searchParams.get('code');
  const flowId = callbackUrl.searchParams.get('sb_flow_id');
  const localIntentId = callbackUrl.searchParams.get('pm_intent');
  if (
    code === null ||
    code.trim() === '' ||
    flowId === null ||
    !flowIdPattern.test(flowId) ||
    (localIntentId !== null && !localIntentPattern.test(localIntentId))
  ) {
    throw new Error('Invalid authentication callback');
  }

  return {
    code,
    flowId,
    ...(localIntentId === null ? {} : { localIntentId }),
  };
}
