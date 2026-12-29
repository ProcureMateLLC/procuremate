import 'server-only';
import { getEnv } from '@/lib/env';
import { requireSourceCredentialConfiguration } from '@/lib/sources/credentials';
import { CloverConnectionError, type CloverConfig } from './connection-contracts';
import { validateCloverConfig } from './oauth';

export function cloverConfig(): CloverConfig {
  const env = getEnv();
  if (
    env.CLOVER_SOURCE_ENABLED !== 'true' ||
    !env.CLOVER_CLIENT_ID ||
    !env.CLOVER_CLIENT_SECRET ||
    !env.CLOVER_ENVIRONMENT
  )
    throw new CloverConnectionError('not_configured');
  requireSourceCredentialConfiguration();
  const config = {
    clientId: env.CLOVER_CLIENT_ID,
    clientSecret: env.CLOVER_CLIENT_SECRET,
    environment: env.CLOVER_ENVIRONMENT,
    appOrigin: env.NEXT_PUBLIC_APP_URL,
  };
  validateCloverConfig(config);
  return config;
}
export function cloverAvailable() {
  try {
    cloverConfig();
    return true;
  } catch {
    return false;
  }
}
export function cloverCaptureAvailable() {
  return getEnv().CLOVER_CAPTURE_ENABLED === 'true' && cloverAvailable();
}
