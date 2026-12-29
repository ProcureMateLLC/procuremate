import { mkdir, readdir, readFile, copyFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { summarizeStartupUi } from './run-device-journeys.mjs';

const credentialNames = [
  'MAESTRO_E2E_EMAIL',
  'MAESTRO_E2E_PASSWORD',
  'MAESTRO_REVIEW_EMAIL',
  'MAESTRO_REVIEW_PASSWORD',
];

// Inspect Maestro's failure tree on the runner. Only fixed markers and booleans
// leave it: native text fields can contain the fixture email or password.
export function summarizeSignInHierarchy(raw, env = {}) {
  const tree = JSON.parse(raw);
  const readOnly = env.REVIEW_ONLY === 'true';
  const email = readOnly ? env.MAESTRO_REVIEW_EMAIL : env.MAESTRO_E2E_EMAIL;
  const password = readOnly ? env.MAESTRO_REVIEW_PASSWORD : env.MAESTRO_E2E_PASSWORD;
  const result = {
    markers: summarizeStartupUi(raw),
    emailFieldPresent: false,
    emailMatchesFixture: null,
    emailFocused: null,
    emailEmpty: null,
    emailBounds: null,
    passwordFieldPresent: false,
    passwordMatchesFixture: null,
    maskedPasswordLengthMatches: null,
    passwordFocused: null,
    passwordEmpty: null,
    passwordBounds: null,
    submitEnabled: null,
  };
  function visit(node) {
    if (node === null || typeof node !== 'object') return;
    const attributes = node.attributes ?? {};
    const id = attributes['resource-id']?.split(':id/').at(-1);
    const value = attributes.value ?? attributes.text ?? '';
    if (id === 'sign-in-email') {
      result.emailFieldPresent = true;
      result.emailBounds = safeBounds(attributes.bounds);
      result.emailEmpty = value === '';
      result.emailFocused = typeof node.focused === 'boolean' ? node.focused : null;
      if (email && typeof value === 'string') result.emailMatchesFixture = value === email;
    }
    if (id === 'sign-in-password') {
      result.passwordFieldPresent = true;
      result.passwordBounds = safeBounds(attributes.bounds);
      result.passwordEmpty = value === '';
      result.passwordFocused = typeof node.focused === 'boolean' ? node.focused : null;
      if (password && typeof value === 'string') {
        if (/^[•●*]+$/.test(value)) {
          result.maskedPasswordLengthMatches = value.length === password.length;
        } else {
          result.passwordMatchesFixture = value === password;
        }
      }
    }
    if (
      result.submitEnabled === null &&
      [attributes.text, attributes['content-desc'], attributes.accessibilityText].includes(
        'Sign in',
      )
    ) {
      if (typeof node.enabled === 'boolean') result.submitEnabled = node.enabled;
    }
    for (const child of node.children ?? []) visit(child);
  }
  visit(tree);
  return result;
}

function safeBounds(value) {
  return typeof value === 'string' && /^\[-?\d+,-?\d+\]\[-?\d+,-?\d+\]$/.test(value) ? value : null;
}

function xmlEscape(value) {
  return value
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

export async function collectDeviceEvidence({ source, report, destination, env = process.env }) {
  await mkdir(destination, { recursive: true });
  const failureUi = [];
  let xml;
  try {
    xml = await readFile(report, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
  if (xml !== undefined) {
    const secrets = credentialNames
      .flatMap((name) => {
        const value = env[name];
        return value ? [value, xmlEscape(value)] : [];
      })
      .sort((a, b) => b.length - a.length);
    for (const secret of secrets) xml = xml.replaceAll(secret, '[redacted]');
    await writeFile(path.join(destination, 'report.xml'), xml);
  }
  async function visit(directory) {
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if (error.code === 'ENOENT') return;
      throw error;
    }
    for (const entry of entries) {
      const absolute = path.join(directory, entry.name);
      if (entry.isDirectory()) await visit(absolute);
      if (
        entry.isFile() &&
        entry.name.endsWith('.json') &&
        path.basename(directory) === 'screen-hierarchy'
      ) {
        try {
          failureUi.push(summarizeSignInHierarchy(await readFile(absolute, 'utf8'), env));
        } catch {
          failureUi.push({ hierarchyUnreadable: true });
        }
      }
      // Deliberate screenshots before credential entry or after sign-in are publishable.
      // Failure screenshots and Maestro command/debug files can contain credentials.
      if (!entry.isFile() || !entry.name.endsWith('.png')) continue;
      const relative = path.relative(source, absolute);
      if (!relative.split(path.sep).includes('takeScreenshot')) continue;
      const target = path.join(destination, 'screenshots', relative);
      await mkdir(path.dirname(target), { recursive: true });
      await copyFile(absolute, target);
    }
  }
  await visit(source);
  if (failureUi.length > 0) {
    await writeFile(path.join(destination, 'failure-ui.json'), JSON.stringify(failureUi, null, 2));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [source, report, destination] = process.argv.slice(2);
  if (!source || !report || !destination)
    throw new Error('Provide source, report and destination paths.');
  await collectDeviceEvidence({ source, report, destination });
}
