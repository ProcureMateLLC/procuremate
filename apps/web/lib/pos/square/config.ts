import 'server-only';
import { getEnv } from '@/lib/env';
import { requireSourceCredentialConfiguration } from '@/lib/sources/credentials';
import { SquareConnectionError, type SquareConfig } from './connection-contracts';
import { validateSquareConfig } from './oauth';

export function squareConfig(allowDisabled = false): SquareConfig {
  const env = getEnv();
  if (
    (!allowDisabled && env.SQUARE_SOURCE_ENABLED !== 'true') ||
    !env.SQUARE_CLIENT_ID ||
    !env.SQUARE_CLIENT_SECRET ||
    !env.SQUARE_ENVIRONMENT
  )
    throw new SquareConnectionError('not_configured');
  requireSourceCredentialConfiguration();
  const config = {
    clientId: env.SQUARE_CLIENT_ID,
    clientSecret: env.SQUARE_CLIENT_SECRET,
    environment: env.SQUARE_ENVIRONMENT,
    appOrigin: env.NEXT_PUBLIC_APP_URL,
  };
  validateSquareConfig(config);
  return config;
}
export function squareAvailable() {
  try {
    squareConfig();
    return true;
  } catch {
    return false;
  }
}
export function squareCaptureAvailable() {
  return getEnv().SQUARE_CAPTURE_ENABLED === 'true' && squareAvailable();
}
