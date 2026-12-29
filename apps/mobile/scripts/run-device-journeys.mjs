import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

// Only fixed app messages may reach CI logs; never dump the native hierarchy,
// which can include the email/password fields after a failed sign-in.
export function summarizeStartupUi(xml) {
  const visibleText = new Set(
    [...xml.matchAll(/(?:text|content-desc)="([^"]*)"/g)].map((match) => match[1]),
  );
  // Maestro's iOS hierarchy is JSON. Keep only text-bearing attributes and
  // publish exact, fixed markers below; never forward arbitrary field values.
  try {
    const visit = (node) => {
      if (node === null || typeof node !== 'object') return;
      for (const [key, value] of Object.entries(node)) {
        if (
          ['text', 'label', 'content-desc', 'accessibilityText'].includes(key) &&
          typeof value === 'string'
        ) {
          visibleText.add(value);
        } else if (typeof value === 'object') visit(value);
      }
    };
    visit(JSON.parse(xml));
  } catch {
    // Android's XML and an unavailable hierarchy are handled by the matcher above.
  }
  if ([...visibleText].some((text) => /^Track, [0-9]+ to review$/.test(text))) {
    visibleText.add('Track');
  }
  return [
    'Welcome back',
    'Welcome back.',
    'Argus',
    'Loading Argus',
    'Argus could not load',
    'Argus needs another try',
    'Past chats',
    'Search past chats',
    'Message Argus',
    'Wrong email or password.',
    'Could not sign in. Please try again.',
    'Could not reach the server. Check your connection and try again.',
    'Please confirm your email — check your inbox for the link.',
    'Signing in',
    'Not Now',
    'Save Password',
    'Checking your account',
    'ProcureMate could not load',
    'Workspace access is unavailable',
    'Update ProcureMate to continue',
    'Main navigation',
    'Home',
    'Track',
  ].filter((label) => visibleText.has(label));
}

export function buildDeviceJourney({ output, report, env }) {
  if (!output || !report) throw new Error('Provide artifact and report paths.');
  const readOnly = env.REVIEW_ONLY === 'true';
  const email = readOnly ? env.MAESTRO_REVIEW_EMAIL : env.MAESTRO_E2E_EMAIL;
  const password = readOnly ? env.MAESTRO_REVIEW_PASSWORD : env.MAESTRO_E2E_PASSWORD;
  if (!email || !password) throw new Error('The selected device suite has no credentials.');
  const suite = readOnly ? 'read-only' : 'flows';
  return {
    args: [
      'test',
      `apps/mobile/e2e/${suite}`,
      '--format',
      'junit',
      '--output',
      report,
      '--test-output-dir',
      output,
    ],
    env: { ...env, MAESTRO_E2E_EMAIL: email, MAESTRO_E2E_PASSWORD: password },
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [output, report] = process.argv.slice(2);
  const command = buildDeviceJourney({ output, report, env: process.env });
  const result = spawnSync('maestro', command.args, { env: command.env, stdio: 'inherit' });
  if (result.error) throw result.error;
  if (result.status !== 0 && process.platform !== 'darwin') {
    const hierarchy = spawnSync('adb', ['exec-out', 'uiautomator', 'dump', '/dev/tty'], {
      encoding: 'utf8',
      timeout: 10_000,
      maxBuffer: 2 * 1024 * 1024,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    process.stdout.write(
      `Startup UI markers: ${JSON.stringify(summarizeStartupUi(hierarchy.stdout ?? ''))}\n`,
    );
  }
  process.exit(result.status ?? 1);
}
