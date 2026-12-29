import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, readFile, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { collectDeviceEvidence, summarizeSignInHierarchy } from '../collect-device-evidence.mjs';
import { buildDeviceJourney, summarizeStartupUi } from '../run-device-journeys.mjs';
import { collectIosDriverDiagnostics } from '../ios-driver-diagnostics.mjs';

test('driver diagnostics report fixed failure kinds without exposing log contents', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'pm-ios-driver-'));
  try {
    await mkdir(path.join(root, 'run'));
    await writeFile(
      path.join(root, 'run', 'maestro.log'),
      'private@example.test token=secret iOS driver not ready in time\n' +
        'Failed to connect to /127.0.0.1:22087 Connection refused',
    );
    await writeFile(
      path.join(root, 'run', 'xctest_runner_2026-09-06_120000.log'),
      'Failed to load the test bundle /private/user/file\nLibrary not loaded: secret-path',
    );
    await writeFile(path.join(root, 'commands.json'), 'Code Signature Invalid secret');
    const result = await collectIosDriverDiagnostics([root, path.join(root, 'missing')]);
    assert.equal(result.logsInspected, 2);
    assert.equal(result.driverTimeout, true);
    assert.equal(result.ipv4ConnectionFailure, true);
    assert.equal(result.bundleLoadFailure, true);
    assert.equal(result.missingLibrary, true);
    assert.equal(result.codeSigningFailure, false);
    assert.doesNotMatch(JSON.stringify(result), /private|secret|token|22087/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('missing driver logs are reported as missing, not successful startup', async () => {
  const result = await collectIosDriverDiagnostics([]);
  assert.equal(result.logsInspected, 0);
  assert.equal(result.driverTimeout, false);
  assert.ok(!Object.hasOwn(result, 'success'));
});

test('app startup diagnostics classify native and JavaScript failures without publishing payloads', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'pm-ios-startup-'));
  try {
    await writeFile(
      path.join(root, 'procuremate-runtime.log'),
      'Unhandled JS Exception: private@example.test secret-password\n' +
        'No script URL provided\nTurboModuleRegistry.getEnforcing: private-module\n' +
        'Failed to load font private-file.ttf\nLibrary not loaded: /private/library\n',
    );
    await writeFile(
      path.join(root, 'procuremate-launch.log'),
      'FBSOpenApplicationServiceErrorDomain token=secret',
    );
    await writeFile(path.join(root, 'unrelated.log'), 'watchdog termination secret');
    const result = await collectIosDriverDiagnostics([root]);
    assert.equal(result.logsInspected, 2);
    assert.equal(result.javascriptFailure, true);
    assert.equal(result.missingJavaScript, true);
    assert.equal(result.nativeModuleFailure, true);
    assert.equal(result.fontLoadFailure, true);
    assert.equal(result.appLaunchFailure, true);
    assert.equal(result.missingLibrary, true);
    assert.equal(result.watchdogTermination, false);
    assert.doesNotMatch(JSON.stringify(result), /private|secret|token|\.ttf/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('startup diagnostics expose only fixed UI markers, never credentials or arbitrary text', () => {
  const markers = summarizeStartupUi(
    '<hierarchy><node text="Welcome back"/><node text="private@example.test"/><node text="private-password"/><node content-desc="ProcureMate could not load"/><node text="Home with sensitive text"/></hierarchy>',
  );
  assert.deepEqual(markers, ['Welcome back', 'ProcureMate could not load']);
  assert.deepEqual(summarizeStartupUi(''), []);
});

test('iOS hierarchy diagnostics recognize review badges without revealing field values', () => {
  const markers = summarizeStartupUi(
    JSON.stringify({
      children: [
        { attributes: { text: 'Track, 12 to review' } },
        { attributes: { label: 'Wrong email or password.' } },
        { attributes: { text: 'private@example.test', value: 'private-password' } },
        { attributes: { text: 'Home with private content' } },
      ],
    }),
  );
  assert.deepEqual(markers, ['Wrong email or password.', 'Track']);
  assert.doesNotMatch(JSON.stringify(markers), /private|12/);
});

test('reviewer credentials can only select the read-only journey', () => {
  const env = { MAESTRO_REVIEW_EMAIL: 'reviewer', MAESTRO_REVIEW_PASSWORD: 'private' };
  assert.throws(
    () => buildDeviceJourney({ output: '/tmp/out', report: '/tmp/report', env }),
    /no credentials/,
  );
  const command = buildDeviceJourney({
    output: '/tmp/out',
    report: '/tmp/report',
    env: { ...env, REVIEW_ONLY: 'true' },
  });
  assert.equal(command.args[1], 'apps/mobile/e2e/read-only');
  assert.equal(command.env.MAESTRO_E2E_EMAIL, 'reviewer');
  assert.ok(!command.args.includes('private'));
  const full = buildDeviceJourney({
    output: '/tmp/out',
    report: '/tmp/report',
    env: {
      ...env,
      MAESTRO_E2E_EMAIL: 'fixture',
      MAESTRO_E2E_PASSWORD: 'full-private',
    },
  });
  assert.equal(full.args[1], 'apps/mobile/e2e/flows');
  assert.equal(full.env.MAESTRO_E2E_EMAIL, 'fixture');
});

test('failure trees report input state without publishing field values', () => {
  const env = {
    REVIEW_ONLY: 'true',
    MAESTRO_REVIEW_EMAIL: 'private@example.test',
    MAESTRO_REVIEW_PASSWORD: 'private-password',
  };
  const tree = {
    children: [
      {
        attributes: {
          'resource-id': 'com.procuremate.app:id/sign-in-email',
          text: env.MAESTRO_REVIEW_EMAIL,
          bounds: '[44,545][397,593]',
        },
      },
      {
        attributes: {
          'resource-id': 'sign-in-password',
          text: '•'.repeat(env.MAESTRO_REVIEW_PASSWORD.length),
          bounds: 'private arbitrary content',
        },
      },
      { attributes: { text: 'Sign in' }, enabled: true },
      { attributes: { text: 'Wrong email or password.' } },
      { attributes: { text: 'private arbitrary content' } },
    ],
  };
  const result = summarizeSignInHierarchy(JSON.stringify(tree), env);
  assert.equal(result.emailMatchesFixture, true);
  assert.equal(result.emailBounds, '[44,545][397,593]');
  assert.equal(result.passwordBounds, null);
  assert.equal(result.maskedPasswordLengthMatches, true);
  assert.equal(result.passwordMatchesFixture, null);
  assert.equal(result.submitEnabled, true);
  assert.deepEqual(result.markers, ['Wrong email or password.']);
  assert.doesNotMatch(JSON.stringify(result), /private|@|•/);
  tree.children[0].attributes.text = 'wrong@example.test';
  tree.children[1].attributes.text = env.MAESTRO_REVIEW_PASSWORD;
  const wrongEmail = summarizeSignInHierarchy(JSON.stringify(tree), env);
  assert.equal(wrongEmail.emailMatchesFixture, false);
  assert.equal(wrongEmail.passwordMatchesFixture, true);
  assert.doesNotMatch(JSON.stringify(wrongEmail), /private|wrong@/);
  assert.equal(summarizeSignInHierarchy('{}', env).emailFieldPresent, false);
});

test('iOS failure summaries read value and accessibilityText from the native driver', () => {
  const result = summarizeSignInHierarchy(
    JSON.stringify({
      children: [
        {
          attributes: { 'resource-id': 'sign-in-email', text: '', value: 'private@example.test' },
          focused: true,
        },
        { attributes: { 'resource-id': 'sign-in-password' }, focused: false },
        {
          attributes: { accessibilityText: 'Sign in' },
          enabled: false,
          children: [{ attributes: { text: 'Sign in' }, enabled: true }],
        },
        { attributes: { accessibilityText: 'Welcome back' } },
      ],
    }),
    { MAESTRO_E2E_EMAIL: 'private@example.test', MAESTRO_E2E_PASSWORD: 'private' },
  );
  assert.equal(result.emailMatchesFixture, true);
  assert.equal(result.emailFocused, true);
  assert.equal(result.passwordEmpty, true);
  assert.equal(result.passwordFocused, false);
  assert.equal(result.submitEnabled, false);
  assert.deepEqual(result.markers, ['Welcome back']);
  assert.doesNotMatch(JSON.stringify(result), /private|@/);
});

test('device evidence excludes credential-bearing debug files and failure screenshots', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'pm-device-evidence-'));
  try {
    const source = path.join(root, 'raw');
    const destination = path.join(root, 'published');
    const report = path.join(root, 'report.xml');
    await mkdir(path.join(source, 'flow', 'takeScreenshot'), { recursive: true });
    await writeFile(path.join(source, 'flow', 'takeScreenshot', '01-home.png'), 'safe-image');
    await writeFile(path.join(source, 'flow', 'failure.png'), 'sign-in-image');
    await writeFile(path.join(source, 'flow', 'commands.json'), 'test-secret');
    await mkdir(path.join(source, 'flow', 'screen-hierarchy'));
    await writeFile(
      path.join(source, 'flow', 'screen-hierarchy', 'private-failure.json'),
      JSON.stringify({
        attributes: { text: 'test-secret' },
        children: [{ attributes: { text: 'Welcome back' } }],
      }),
    );
    await writeFile(
      report,
      '<failure>test-secret a&amp;b&amp;secret reviewer@example.test</failure>',
    );
    await collectDeviceEvidence({
      source,
      report,
      destination,
      env: {
        MAESTRO_E2E_PASSWORD: 'test-secret',
        MAESTRO_REVIEW_PASSWORD: 'a&b&secret',
        MAESTRO_REVIEW_EMAIL: 'reviewer@example.test',
      },
    });
    assert.equal(
      await readFile(path.join(destination, 'report.xml'), 'utf8'),
      '<failure>[redacted] [redacted] [redacted]</failure>',
    );
    assert.deepEqual(await readdir(path.join(destination, 'screenshots', 'flow')), [
      'takeScreenshot',
    ]);
    assert.equal(
      await readFile(
        path.join(destination, 'screenshots', 'flow', 'takeScreenshot', '01-home.png'),
        'utf8',
      ),
      'safe-image',
    );
    assert.deepEqual((await readdir(destination)).sort(), [
      'failure-ui.json',
      'report.xml',
      'screenshots',
    ]);
    const failureUi = await readFile(path.join(destination, 'failure-ui.json'), 'utf8');
    assert.deepEqual(JSON.parse(failureUi)[0].markers, ['Welcome back']);
    assert.doesNotMatch(failureUi, /test-secret|private-failure/);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('an early failure produces no fabricated passing report', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'pm-device-evidence-'));
  try {
    const destination = path.join(root, 'published');
    await collectDeviceEvidence({
      source: path.join(root, 'missing'),
      report: path.join(root, 'missing.xml'),
      destination,
    });
    assert.deepEqual(await readdir(destination), []);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
