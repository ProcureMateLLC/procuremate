import { z } from 'zod';

const runtimeConfigSchema = z.object({
  EXPO_PUBLIC_API_BASE_URL: z.string().url(),
  EXPO_PUBLIC_SUPABASE_URL: z.string().url(),
  EXPO_PUBLIC_SUPABASE_ANON_KEY: z.string().min(1),
});

export type RuntimeConfig = z.infer<typeof runtimeConfigSchema>;

export type ReadRuntimeConfigOptions = Readonly<{
  isDevelopment?: boolean;
}>;

function isPrivateIpv4Address(hostname: string): boolean {
  const octets = hostname.split('.').map(Number);

  if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet))) {
    return false;
  }

  const [first, second, third, fourth] = octets;

  if (
    first === undefined ||
    second === undefined ||
    third === undefined ||
    fourth === undefined ||
    octets.some((octet) => octet < 0 || octet > 255)
  ) {
    return false;
  }

  return (
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168)
  );
}

function isAllowedDevelopmentHttpOrigin(apiBaseUrl: string): boolean {
  const { hostname, protocol } = new URL(apiBaseUrl);

  if (protocol !== 'http:') {
    return false;
  }

  const normalizedHostname = hostname.toLowerCase();

  return (
    normalizedHostname === 'localhost' ||
    normalizedHostname === '127.0.0.1' ||
    normalizedHostname === '::1' ||
    normalizedHostname === '[::1]' ||
    isPrivateIpv4Address(normalizedHostname)
  );
}

export function readRuntimeConfig(
  env: Record<string, string | undefined>,
  { isDevelopment = false }: ReadRuntimeConfigOptions = {},
): RuntimeConfig {
  const config = runtimeConfigSchema.parse(env);

  if (
    !config.EXPO_PUBLIC_API_BASE_URL.startsWith('https://') &&
    !(isDevelopment && isAllowedDevelopmentHttpOrigin(config.EXPO_PUBLIC_API_BASE_URL))
  ) {
    throw new Error('EXPO_PUBLIC_API_BASE_URL must use HTTPS');
  }

  return config;
}
