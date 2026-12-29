import { pathToFileURL } from 'node:url';

export const mobileRuntimeVariableNames = Object.freeze([
  'EXPO_PUBLIC_SUPABASE_URL',
  'EXPO_PUBLIC_SUPABASE_ANON_KEY',
  'EXPO_PUBLIC_API_BASE_URL',
]);

const endpointNames = Object.freeze(['EXPO_PUBLIC_SUPABASE_URL', 'EXPO_PUBLIC_API_BASE_URL']);

export function validateMobileRuntimeEnvironment(environment) {
  const errors = [];
  const missingNames = mobileRuntimeVariableNames.filter((name) => !environment[name]?.trim());

  if (missingNames.length > 0) {
    errors.push(`Missing required mobile runtime configuration: ${missingNames.join(', ')}`);
  }

  for (const name of endpointNames) {
    const value = environment[name]?.trim();
    if (!value) continue;

    try {
      if (new URL(value).protocol !== 'https:') errors.push(`${name} must use HTTPS`);
    } catch {
      errors.push(`${name} must be a valid URL`);
    }
  }

  return errors;
}

function run() {
  const errors = validateMobileRuntimeEnvironment(process.env);
  for (const error of errors) process.stderr.write(`${error}\n`);
  if (errors.length > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) run();
