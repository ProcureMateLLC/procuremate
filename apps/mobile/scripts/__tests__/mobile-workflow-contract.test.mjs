import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import test from 'node:test';

import { auditNativeParity } from '../audit-native-parity.mjs';
import './qa-api-acceptance.test.mjs';
import './source-text.test.mjs';

const repositoryRoot = fileURLToPath(new URL('../../../../', import.meta.url));

async function readRepositoryFile(relativePath) {
  return readFile(path.join(repositoryRoot, relativePath), 'utf8');
}

test('API-only QA uses the shared account lock and skips every native job', async () => {
  const workflow = await readRepositoryFile('.github/workflows/mobile-ci.yml');
  assert.match(workflow, /options:[\s\S]*?- api-only/);
  const api = readWorkflowJob(workflow, 'api-acceptance', 'creds');
  assert.match(
    api,
    /github.event_name == 'workflow_dispatch' && inputs.journey_suite == 'api-only'/,
  );
  assert.match(api, /runs-on: ubuntu-latest/);
  assert.match(api, /timeout-minutes: 8/);
  assert.match(api, /group: shared-web-qa-accounts\s+cancel-in-progress: false\s+queue: max/);
  assert.match(api, /QA_USER_PASSWORD: \$\{\{ secrets.QA_USER_PASSWORD \}\}/);
  assert.doesNotMatch(
    api,
    /SERVICE_ROLE|MOBILE_REVIEW|MOBILE_E2E|npm ci|prebuild|xcodebuild|gradle/,
  );
  assert.match(api, /node --test apps\/mobile\/scripts\/__tests__\/qa-api-acceptance.test.mjs/);
  assert.match(api, /node apps\/mobile\/scripts\/qa-api-acceptance.mjs/);
  const jobs = ['creds', 'ios', 'android', 'e2e-android', 'e2e-ios', 'report-scheduled-failure'];
  for (let index = 0; index < jobs.length; index++) {
    const job = jobs[index + 1]
      ? readWorkflowJob(workflow, jobs[index], jobs[index + 1])
      : workflow.slice(workflow.indexOf(`  ${jobs[index]}:`));
    const beforeRunner = job.slice(0, job.indexOf('runs-on:'));
    assert.match(beforeRunner, /inputs.journey_suite != 'api-only'/, jobs[index]);
  }
});

function readWorkflowJob(workflow, jobName, nextJobName) {
  const startMarker = `\n  ${jobName}:`;
  const endMarker = `\n  ${nextJobName}:`;
  const start = workflow.indexOf(startMarker);
  const end = workflow.indexOf(endMarker, start + startMarker.length);

  assert.notEqual(start, -1, `workflow is missing the ${jobName} job`);
  assert.notEqual(end, -1, `workflow is missing the ${nextJobName} job after ${jobName}`);

  return workflow.slice(start, end);
}

test('Apple status dispatch skips signing and uses only the existing App Store API credential', async () => {
  const workflow = await readRepositoryFile('.github/workflows/mobile-release.yml');
  const status = readWorkflowJob(workflow, 'apple-status', 'preflight');
  const preflight = readWorkflowJob(workflow, 'preflight', 'ios');
  assert.match(status, /if: github\.event_name == 'workflow_dispatch' && inputs\.status_only/);
  assert.match(preflight, /always\(\)/);
  assert.match(preflight, /github\.event_name == 'workflow_dispatch' && !inputs\.status_only/);
  assert.match(status, /run: node apps\/mobile\/scripts\/apple-build-status\.mjs/);
  assert.doesNotMatch(
    status,
    /npm ci|xcodebuild|upload-artifact|APPLE_DIST_CERT|GOOGLE_PLAY|SENTRY_AUTH_TOKEN/,
  );
  assert.match(status, /APPLE_STATUS_BUILD: \$\{\{ inputs\.build_number \}\}/);
});

test('signed releases require the live OAuth redirect check before building', async () => {
  const workflow = await readRepositoryFile('.github/workflows/mobile-release.yml');
  const preflight = readWorkflowJob(workflow, 'preflight', 'ios');
  assert.match(preflight, /run: node apps\/mobile\/scripts\/verify-auth-redirect\.mjs/);
  assert.doesNotMatch(preflight, /continue-on-error/);
  assert.match(workflow, /ios:[\s\S]*?needs: preflight/);
  assert.match(workflow, /android:[\s\S]*?needs: preflight/);
});

test('iOS startup evidence stops before credentials and uploads exclude raw runtime logs', async () => {
  const workflow = await readRepositoryFile('.github/workflows/mobile-ci.yml');
  const ios = readWorkflowJob(workflow, 'e2e-ios', 'report-scheduled-failure');
  const capture = ios.indexOf('01-app-before-credentials.png');
  const journey = ios.indexOf('node apps/mobile/scripts/run-device-journeys.mjs');
  assert.ok(capture > 0 && capture < journey);
  const recording = ios.indexOf('recordVideo');
  const stopRecording = ios.indexOf('          kill -INT "$VIDEO_PID"');
  assert.ok(recording > 0 && recording < stopRecording && stopRecording < journey);
  const upload = ios.slice(
    ios.indexOf('- name: Upload fresh pre-credential iOS startup screens'),
    ios.indexOf('- name: Collect credential-safe device evidence'),
  );
  assert.match(upload, /ios-startup\/00-simulator\.png/);
  assert.match(upload, /ios-startup\/01-app-before-credentials\.png/);
  assert.match(upload, /ios-startup\/02-launch\.mp4/);
  assert.doesNotMatch(
    upload,
    /\.log|ios-startup\/\*|path:\s*\$\{\{ runner\.temp \}\}\/ios-startup\s*$/m,
  );
  assert.match(ios, /PROCUREMATE_RUNTIME_LOG_CAPTURE_FAILED/);
});

test('iOS simulator signs with an app identity before accessing the real Keychain', async () => {
  const workflow = await readRepositoryFile('.github/workflows/mobile-ci.yml');
  const simulator = readWorkflowJob(workflow, 'e2e-ios', 'report-scheduled-failure');
  assert.match(simulator, /CODE_SIGNING_ALLOWED=YES CODE_SIGN_IDENTITY=- CODE_SIGN_STYLE=Manual/);
  assert.match(simulator, /DEVELOPMENT_TEAM=6H8VWW4K3H build/);
  assert.doesNotMatch(
    simulator,
    /CODE_SIGNING_ALLOWED=NO|APPLE_DIST_CERT|APPLE_PROVISIONING_PROFILE/,
  );
  assert.match(simulator, /codesign --verify --strict/);
  assert.match(simulator, /python3 apps\/mobile\/scripts\/verify-ios-simulator-entitlements\.py/);
  assert.match(simulator, /"\$APP\/ProcureMate" '6H8VWW4K3H\.com\.procuremate\.app'/);
  assert.ok(
    simulator.indexOf('python3 apps/mobile/scripts/verify-ios-simulator-entitlements.py') <
      simulator.indexOf('xcrun simctl install'),
  );
});

test('simulator reuse is exact, verified, and saved before any credentials are entered', async () => {
  const workflow = await readRepositoryFile('.github/workflows/mobile-ci.yml');
  const ios = readWorkflowJob(workflow, 'e2e-ios', 'report-scheduled-failure');
  const restore = ios.slice(
    ios.indexOf('- name: Restore compiled simulator app'),
    ios.indexOf('- name: Cache CocoaPods downloads'),
  );
  assert.match(restore, /apps\/mobile\/src\/\*\*/);
  assert.match(restore, /apps\/mobile\/plugins\/\*\*/);
  assert.match(restore, /packages\/shared-types\/\*\*/);
  assert.match(restore, /simulator-config.outputs.digest/);
  assert.doesNotMatch(restore, /restore-keys/);
  const fingerprint = ios.slice(
    ios.indexOf('- name: Fingerprint simulator'),
    ios.indexOf('- name: Restore compiled'),
  );
  assert.match(fingerprint, /xcodebuild.*-version/);
  assert.match(fingerprint, /EXPO_PUBLIC_SUPABASE_URL/);
  assert.match(fingerprint, /EXPO_PUBLIC_SUPABASE_ANON_KEY/);
  assert.match(fingerprint, /EXPO_PUBLIC_API_BASE_URL/);
  assert.doesNotMatch(fingerprint, /MAESTRO_.*PASSWORD/);
  const verification = ios.slice(
    ios.indexOf('- name: Verify simulator signing'),
    ios.indexOf('- name: Retain compiled'),
  );
  assert.doesNotMatch(verification, /cache-hit/);
  assert.ok(ios.indexOf('- name: Retain compiled') < ios.indexOf('xcrun simctl install'));
  const signIn = await readRepositoryFile('apps/mobile/e2e/subflows/sign-in.yaml');
  assert.match(signIn, /inputText: \$\{MAESTRO_E2E_EMAIL\}/);
  assert.match(signIn, /inputText: \$\{MAESTRO_E2E_PASSWORD\}/);
  assert.match(
    signIn,
    /inputText: \$\{MAESTRO_E2E_PASSWORD\}[\s\S]*platform: iOS[\s\S]*text: 'Password'[\s\S]*index: 0[\s\S]*platform: Android[\s\S]*- hideKeyboard\s+- scrollUntilVisible:/,
  );
  assert.ok(signIn.indexOf('00-email-before-credentials') < signIn.indexOf('inputText:'));
  assert.match(signIn, /waitForAnimationToEnd/);
});

test('iOS-only diagnostics cannot replace full acceptance or run writes', async () => {
  const workflow = await readRepositoryFile('.github/workflows/mobile-ci.yml');
  const creds = readWorkflowJob(workflow, 'creds', 'ios');
  const android = readWorkflowJob(workflow, 'android', 'e2e-android');
  const ios = readWorkflowJob(workflow, 'e2e-ios', 'report-scheduled-failure');
  assert.match(workflow, /ios_only:[\s\S]*?type: boolean\s+default: false/);
  assert.match(
    creds,
    /if: inputs\.ios_only && inputs\.journey_suite != 'read-only'\s+run: \|[\s\S]*?exit 1/,
  );
  assert.match(android, /!inputs\.ios_only &&/);
  assert.match(
    ios,
    /github\.event_name == 'workflow_dispatch' && inputs\.ios_only &&\s+inputs\.journey_suite == 'read-only' && needs\.e2e-android\.result == 'skipped'/,
  );
  assert.match(
    ios,
    /REVIEW_ONLY: \$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.journey_suite == 'read-only' \}\}/,
  );
});

function assertAndroidAssemblyContract(androidJob) {
  assert.match(androidJob, /^\s*run: \.\/gradlew assembleDebug --no-daemon\s*$/m);
  assert.doesNotMatch(androidJob, /\btestDebugUnitTest\b/);
}

test('mobile workflows invoke only declared package scripts', async () => {
  const packageJson = JSON.parse(await readRepositoryFile('apps/mobile/package.json'));
  const workflowSources = await Promise.all(
    [
      '.github/workflows/mobile-ci.yml',
      '.github/workflows/mobile-release.yml',
      '.github/workflows/test.yml',
    ].map(readRepositoryFile),
  );
  const invokedScripts = workflowSources.flatMap((source) =>
    [...source.matchAll(/npm --workspace @procuremate\/mobile run ([\w:-]+)/g)].map(
      (match) => match[1],
    ),
  );

  for (const script of invokedScripts) {
    assert.equal(
      typeof packageJson.scripts?.[script],
      'string',
      `workflow invokes missing @procuremate/mobile script: ${script}`,
    );
  }
});

test('mobile CI compiles both native platforms without Capacitor artifacts', async () => {
  const workflow = await readRepositoryFile('.github/workflows/mobile-ci.yml');
  // Job order after the 2026-08 cost pass: creds, ios, android, e2e-android,
  // e2e-ios. The Expo export moved to test.yml's mobile job (asserted below);
  // this workflow owns everything needing a native toolchain or a device.
  const androidJob = readWorkflowJob(workflow, 'android', 'e2e-android');

  assert.doesNotMatch(workflow, /\bnpx cap\b|apps\/mobile\/out|apps\/mobile\/ios\/App/);
  assert.match(workflow, /EXPO_PUBLIC_SUPABASE_URL/);
  assert.match(workflow, /EXPO_PUBLIC_SUPABASE_ANON_KEY/);
  assert.match(workflow, /EXPO_PUBLIC_API_BASE_URL/);
  assert.match(workflow, /expo prebuild --platform android --clean --no-install/);
  assert.match(androidJob, /^\s*run: \.\/gradlew assembleRelease --no-daemon\s*$/m);
  assert.match(androidJob, /ORG_GRADLE_PROJECT_reactNativeArchitectures: x86_64/);
  assert.match(androidJob, /assets\/index\.android\.bundle/);
  assert.match(androidJob, /lib\/x86_64\/libreactnative\.so/);
  assert.doesNotMatch(androidJob, /\bassembleDebug\b/);
  assert.match(workflow, /expo prebuild --platform ios --clean --no-install/);
  assert.match(workflow, /xcodebuild -workspace ProcureMate\.xcworkspace -scheme ProcureMate/);
});

test('mobile CI restores the required Android gate cache without a disk-heavy post-job save', async () => {
  const [mobileCiWorkflow, requiredWorkflow] = await Promise.all([
    readRepositoryFile('.github/workflows/mobile-ci.yml'),
    readRepositoryFile('.github/workflows/test.yml'),
  ]);
  const mobileCiAndroid = readWorkflowJob(mobileCiWorkflow, 'android', 'e2e-android');
  const requiredAndroid = readWorkflowJob(requiredWorkflow, 'mobile-android', 'migrations');
  const cacheKey =
    /key: (gradle-\$\{\{ runner\.os \}\}-\$\{\{ hashFiles\('package-lock\.json', 'apps\/mobile\/package\.json'\) \}\})/;

  assert.match(mobileCiAndroid, /uses: actions\/cache\/restore@/);
  assert.doesNotMatch(mobileCiAndroid, /uses: actions\/cache@/);
  assert.match(requiredAndroid, /uses: actions\/cache@/);
  assert.equal(mobileCiAndroid.match(cacheKey)?.[1], requiredAndroid.match(cacheKey)?.[1]);
});

test('device jobs survive the skipped PR-only ancestor and require successful prerequisites', async () => {
  const workflow = await readRepositoryFile('.github/workflows/mobile-ci.yml');
  for (const [name, next, prerequisite] of [
    ['e2e-android', 'e2e-ios', 'android'],
    ['e2e-ios', 'report-scheduled-failure', 'e2e-android'],
  ]) {
    const job = readWorkflowJob(workflow, name, next);
    const condition = job.match(/    if: >-\r?\n([\s\S]*?)    runs-on:/)?.[1];
    assert.ok(condition, `${name} must explicitly gate its dependency results`);
    assert.ok(
      condition.includes('!cancelled()'),
      'default success() would inherit the skipped ancestor',
    );
    assert.ok(condition.includes("needs.creds.result == 'success'"));
    assert.ok(condition.includes("needs.creds.outputs.run == 'true'"));
    assert.ok(condition.includes(`needs.${prerequisite}.result == 'success'`));
  }
});

test('required mobile checks are real Jest, contract, and Expo checks', async () => {
  const workflow = await readRepositoryFile('.github/workflows/test.yml');
  const mobileJob = readWorkflowJob(workflow, 'mobile', 'mobile-android');
  const androidJob = readWorkflowJob(workflow, 'mobile-android', 'migrations');

  assert.doesNotMatch(mobileJob, /@procuremate\/mobile run test:e2e|playwright install/);
  assert.match(mobileJob, /Unit tests \(Jest\)/);
  assert.match(mobileJob, /@procuremate\/mobile run test:product-query-audit/);
  assert.match(mobileJob, /@procuremate\/mobile run audit:product-queries/);
  assert.match(mobileJob, /@procuremate\/mobile run test:android-intent-contract/);
  assert.match(mobileJob, /@procuremate\/mobile run doctor/);
  // The Expo export lives here (Linux), not in mobile-ci.yml.
  assert.match(mobileJob, /Static Expo exports/);

  assert.match(androidJob, /needs: \[changes, mobile\]/);
  assert.match(androidJob, /needs\.mobile\.result == 'success'/);
  assert.match(androidJob, /expo prebuild --platform android --clean --no-install/);
  assertAndroidAssemblyContract(androidJob);

  // The 2026-08 cost pass moved iOS native builds OFF the per-PR path: macOS
  // runners bill 10x, and mobile-ci.yml owns the iOS compile on
  // native-affecting paths + weekly cron. test.yml must stay Linux-only so a
  // per-PR macOS job cannot quietly come back.
  assert.doesNotMatch(workflow, /runs-on: macos/);

  assert.match(
    workflow,
    /needs:\s*\[\s*changes,\s*format,\s*agent-checker,\s*camera-checker,\s*web,\s*web-tests,\s*mobile,\s*mobile-android,\s*migrations,/,
  );
  assert.match(workflow, /mobile-android\) result="\$\{\{ needs\.mobile-android\.result \}\}"/);
});

test('Android native build contracts reject block-scalar unit-test invocations', () => {
  const blockScalarJob = `
  android:
    steps:
      - name: Compile Android application
        run: ./gradlew assembleDebug --no-daemon
      - name: Reintroduced Android unit tests
        run: |
          ./gradlew testDebugUnitTest assembleDebug --no-daemon
`;

  assert.throws(() => assertAndroidAssemblyContract(blockScalarJob), /testDebugUnitTest/);
});

test('store release automatically publishes shipped mobile changes and keeps manual controls', async () => {
  const workflow = await readRepositoryFile('.github/workflows/mobile-release.yml');

  // The retired Capacitor pipeline must never come back through this door.
  assert.doesNotMatch(workflow, /\bnpx cap\b|apps\/mobile\/out|apps\/mobile\/ios\/App/);

  assert.match(workflow, /push:\s+branches: \[main\]/);
  assert.match(workflow, /workflow_dispatch:/);
  const triggers = workflow.slice(workflow.indexOf('\non:'), workflow.indexOf('\npermissions:'));
  assert.doesNotMatch(triggers, /\n\s+paths:/);
  assert.match(workflow, /mobile_release: \$\{\{ steps\.filter\.outputs\.mobile_release \}\}/);
  assert.match(workflow, /github\.event_name == 'push' && 'both' \|\| inputs\.platform/);

  // It really does produce store artifacts.
  assert.match(workflow, /xcodebuild -exportArchive/);
  assert.match(workflow, /gradlew bundleRelease/);

  // And it refuses to begin when the credentials are absent, naming them,
  // rather than failing half way through signing.
  assert.match(workflow, /Signing material present/);
  assert.match(workflow, /Missing release configuration/);
  assert.match(workflow, /exit 1/);

  // Pushes upload automatically; manual dispatch still controls upload through
  // normalized, non-secret outputs from preflight.
  assert.match(workflow, /if \[ "\$EVENT_NAME" = push \]/);
  assert.match(workflow, /name: Publish iOS to TestFlight/);
  assert.match(workflow, /name: Publish Android to Play Internal/);
  assert.doesNotMatch(workflow, /if: inputs\.upload/);

  // Every pending production run is retained in the queue before preflight.
  // Build-only and status checks use a run-specific validation group.
  assert.match(workflow, /group: .*'mobile-store-release'/);
  assert.match(workflow, /queue: max/);
  assert.doesNotMatch(workflow, /group: mobile-release-(ios|android)/);
  assert.match(workflow, /Manual mobile store release/);
  assert.match(workflow, /actions: read/);

  // Signing material is never left on a runner that may be reused.
  assert.match(workflow, /rm -f "\$RUNNER_TEMP\/upload\.jks"/);
  assert.match(workflow, /Shred the keystore/);
});

test('release validates runtime before signing and configures source-map uploads', async () => {
  const workflow = await readRepositoryFile('.github/workflows/mobile-release.yml');
  const preflight = readWorkflowJob(workflow, 'preflight', 'ios');
  const ios = readWorkflowJob(workflow, 'ios', 'android');
  const android = readWorkflowJob(workflow, 'android', 'upload_ios');
  assert.match(preflight, /run: node apps\/mobile\/scripts\/validate-runtime-config\.mjs/);
  for (const job of [ios, android]) {
    const validation = job.indexOf('run validate:runtime-config');
    assert.ok(validation >= 0 && validation < job.indexOf('expo prebuild'));
  }
  assert.match(workflow, /SENTRY_ORG: \$\{\{ vars\.SENTRY_ORG \}\}/);
  assert.match(workflow, /SENTRY_PROJECT: \$\{\{ vars\.SENTRY_PROJECT \}\}/);
  assert.match(workflow, /EXPO_PUBLIC_SENTRY_DSN: \$\{\{ secrets\.EXPO_PUBLIC_SENTRY_DSN \}\}/);
  assert.match(
    preflight,
    /for name in SENTRY_AUTH_TOKEN SENTRY_ORG SENTRY_PROJECT EXPO_PUBLIC_SENTRY_DSN/,
  );
});

test('release preflight normalizes automatic uploads without letting missing Play access block iOS', async () => {
  const workflow = await readRepositoryFile('.github/workflows/mobile-release.yml');
  const preflight = readWorkflowJob(workflow, 'preflight', 'ios');
  const check = preflight.slice(preflight.indexOf('\n      - id: check'));
  const block = check.match(/        run: \|\r?\n([\s\S]*)/);
  assert.ok(block);
  assert.match(preflight, /EVENT_NAME: \$\{\{ github\.event_name \}\}/);
  assert.match(preflight, /RELEASE_REF: \$\{\{ github\.ref \}\}/);
  assert.match(preflight, /REQUESTED_UPLOAD: \$\{\{ inputs\.upload \}\}/);
  assert.match(preflight, /play_blocked=false/);
  const program = block[1].replace(/^ {10}/gm, '');
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), 'procuremate-release-preflight-'));
  const signing = {
    APPLE_TEAM_ID: 'fixture',
    APPLE_DIST_CERT_P12_BASE64: 'fixture',
    APPLE_DIST_CERT_PASSWORD: 'fixture',
    APPLE_PROVISIONING_PROFILE_BASE64: 'fixture',
    ANDROID_KEYSTORE_BASE64: 'fixture',
    ANDROID_KEYSTORE_PASSWORD: 'fixture',
    ANDROID_KEY_ALIAS: 'fixture',
    ANDROID_KEY_PASSWORD: 'fixture',
    SENTRY_AUTH_TOKEN: 'fixture',
    SENTRY_ORG: 'fixture',
    SENTRY_PROJECT: 'fixture',
    EXPO_PUBLIC_SENTRY_DSN: 'fixture',
  };
  const upload = {
    APP_STORE_CONNECT_KEY_ID: 'fixture',
    APP_STORE_CONNECT_ISSUER_ID: 'fixture',
    APP_STORE_CONNECT_KEY_BASE64: 'fixture',
    GOOGLE_PLAY_WORKLOAD_IDENTITY_PROVIDER: 'fixture-provider',
    GOOGLE_PLAY_SERVICE_ACCOUNT: 'fixture-publisher',
  };
  const bash =
    process.platform === 'win32'
      ? path.join(process.env.ProgramFiles || 'C:/Program Files', 'Git/bin/bash.exe')
      : 'bash';
  try {
    for (const platform of ['ios', 'android', 'both']) {
      const cases = [
        [{ EVENT_NAME: 'workflow_dispatch', REQUESTED_UPLOAD: 'false' }, true],
        [{ EVENT_NAME: 'workflow_dispatch', REQUESTED_UPLOAD: 'true' }, false],
        [{ EVENT_NAME: 'workflow_dispatch', REQUESTED_UPLOAD: 'true', ...upload }, true],
        [
          {
            EVENT_NAME: 'push',
            REQUESTED_UPLOAD: '',
            APP_STORE_CONNECT_KEY_ID: 'fixture',
            APP_STORE_CONNECT_ISSUER_ID: 'fixture',
            APP_STORE_CONNECT_KEY_BASE64: 'fixture',
          },
          true,
        ],
        [{ EVENT_NAME: 'push', REQUESTED_UPLOAD: '', ...upload }, true],
        ...['GOOGLE_PLAY_WORKLOAD_IDENTITY_PROVIDER', 'GOOGLE_PLAY_SERVICE_ACCOUNT'].flatMap(
          (missing) => [
            [
              {
                EVENT_NAME: 'workflow_dispatch',
                REQUESTED_UPLOAD: 'true',
                ...upload,
                [missing]: '',
              },
              platform === 'ios',
            ],
            [{ EVENT_NAME: 'push', REQUESTED_UPLOAD: '', ...upload, [missing]: '' }, true],
          ],
        ),
        [
          {
            EVENT_NAME: 'push',
            REQUESTED_UPLOAD: '',
            IOS_ALREADY_UPLOADED: 'true',
            APPLE_TEAM_ID: '',
            APPLE_DIST_CERT_P12_BASE64: '',
            APPLE_DIST_CERT_PASSWORD: '',
            APPLE_PROVISIONING_PROFILE_BASE64: '',
            ...upload,
          },
          true,
        ],
        [
          {
            EVENT_NAME: 'workflow_dispatch',
            REQUESTED_UPLOAD: 'true',
            REQUESTED_VERSION: '1.0.1',
            ...upload,
          },
          false,
        ],
        [
          {
            EVENT_NAME: 'workflow_dispatch',
            RELEASE_REF: 'refs/heads/feature',
            REQUESTED_UPLOAD: 'true',
            ...upload,
          },
          false,
        ],
        [
          { EVENT_NAME: 'workflow_dispatch', REQUESTED_UPLOAD: 'false', SENTRY_AUTH_TOKEN: '' },
          false,
        ],
        [
          {
            EVENT_NAME: 'workflow_dispatch',
            REQUESTED_UPLOAD: 'false',
            APPLE_DIST_CERT_PASSWORD: '',
            ANDROID_KEY_PASSWORD: '',
          },
          false,
        ],
      ];
      for (const [index, [overrides, accepted]] of cases.entries()) {
        const output = path.join(fixtureRoot, `output-${platform}-${index}`).replaceAll('\\', '/');
        const summary = path
          .join(fixtureRoot, `summary-${platform}-${index}`)
          .replaceAll('\\', '/');
        const result = spawnSync(bash, ['-c', program], {
          cwd: repositoryRoot,
          encoding: 'utf8',
          env: {
            ...process.env,
            ...Object.fromEntries(Object.keys(upload).map((name) => [name, ''])),
            ...signing,
            PLATFORM: platform,
            IOS_SUPERSEDED: 'false',
            ANDROID_SUPERSEDED: 'false',
            IOS_ALREADY_UPLOADED: 'false',
            RELEASE_REF: 'refs/heads/main',
            REQUESTED_VERSION: '',
            GITHUB_RUN_NUMBER: '99',
            GITHUB_OUTPUT: output,
            GITHUB_STEP_SUMMARY: summary,
            ...overrides,
          },
        });
        assert.equal(result.error, undefined);
        assert.equal(result.status === 0, accepted, result.stderr || result.stdout);
        if (accepted) {
          const outputs = await readFile(output, 'utf8');
          assert.match(outputs, /version=1\.0\.0/);
          if (overrides.IOS_ALREADY_UPLOADED === 'true' && platform !== 'android') {
            assert.match(outputs, /ios=false/);
            assert.match(outputs, /ios_upload=true/);
            assert.match(outputs, /ios_already_uploaded=true/);
          }
          if (
            overrides.EVENT_NAME === 'push' &&
            (!overrides.GOOGLE_PLAY_WORKLOAD_IDENTITY_PROVIDER ||
              !overrides.GOOGLE_PLAY_SERVICE_ACCOUNT)
          ) {
            assert.match(
              outputs,
              new RegExp(`play_blocked=${platform === 'ios' ? 'false' : 'true'}`),
            );
            assert.match(outputs, /play_upload=false/);
          }
        }
      }
    }
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test('release queue skips each platform only after a newer store publication', async () => {
  const workflow = await readRepositoryFile('.github/workflows/mobile-release.yml');
  const preflight = readWorkflowJob(workflow, 'preflight', 'ios');
  const order = preflight.indexOf('node apps/mobile/scripts/find-superseding-release.mjs');
  const runtime = preflight.indexOf('node apps/mobile/scripts/validate-runtime-config.mjs');
  assert.ok(order >= 0 && runtime > order);
  assert.match(preflight, /ios_superseded=\$ios_superseded/);
  assert.match(preflight, /android_superseded=\$android_superseded/);
  assert.match(preflight, /ios_upload_run=/);
  assert.match(preflight, /ios_already_uploaded=\$ios_already_uploaded/);
  assert.match(preflight, /if: steps\.order\.outputs\.all_superseded != 'true'/);
  assert.match(preflight, /iOS already published by mobile release run/);
  assert.match(preflight, /Android already published by mobile release run/);
  assert.match(preflight, /if \[ "\$IOS_SUPERSEDED" = true \]; then want_ios=false; fi/);
  assert.match(preflight, /if \[ "\$ANDROID_SUPERSEDED" = true \]; then want_android=false; fi/);
});

test('store publication waits for every selected signed artifact and retries iOS safely', async () => {
  const workflow = await readRepositoryFile('.github/workflows/mobile-release.yml');
  const ios = readWorkflowJob(workflow, 'ios', 'android');
  const android = readWorkflowJob(workflow, 'android', 'upload_ios');
  const uploadIos = readWorkflowJob(workflow, 'upload_ios', 'publish_ios');
  const publishIos = readWorkflowJob(workflow, 'publish_ios', 'publish_android');
  const publishAndroid = readWorkflowJob(workflow, 'publish_android', 'report-play-blocked');
  assert.match(ios, /if-no-files-found: error/);
  assert.match(android, /if-no-files-found: error/);
  for (const publish of [uploadIos, publishAndroid]) {
    assert.match(publish, /needs: \[preflight, ios, android\]/);
    assert.match(publish, /always\(\)/);
    assert.match(
      publish,
      /needs\.preflight\.outputs\.ios != 'true' \|\| needs\.ios\.result == 'success'/,
    );
    assert.match(
      publish,
      /needs\.preflight\.outputs\.android != 'true' \|\| needs\.android\.result == 'success'/,
    );
    assert.match(publish, /actions\/download-artifact@3e5f45b2/);
  }
  assert.match(publishIos, /needs: \[preflight, ios, android, upload_ios\]/);
  assert.match(publishIos, /needs\.upload_ios\.result == 'success'/);
  assert.match(uploadIos, /name: Upload iOS archive to TestFlight/);
  assert.match(uploadIos, /xcrun altool --upload-app/);
  assert.match(uploadIos, /needs\.preflight\.outputs\.ios_already_uploaded != 'true'/);
  assert.doesNotMatch(uploadIos, /APPLE_STATUS_WAIT_FOR_VALID|apple-build-status/);
  assert.match(publishIos, /name: Verify iOS processing for TestFlight/);
  assert.match(publishIos, /APPLE_STATUS_WAIT_FOR_VALID: 'true'/);
  assert.match(
    publishIos,
    /needs\.preflight\.outputs\.ios_already_uploaded == 'true' \|\| needs\.upload_ios\.result == 'success'/,
  );
  assert.doesNotMatch(publishIos, /xcrun altool --upload-app|procuremate-ios-ipa/);
  assert.doesNotMatch(publishIos, /GOOGLE_PLAY_|upload-google-play/);
  assert.match(publishAndroid, /name: Upload Android bundle to Play Internal/);
  assert.doesNotMatch(publishAndroid, /APPLE_STATUS_WAIT_FOR_VALID|apple-build-status/);
  assert.doesNotMatch(ios, /Upload iOS archive to TestFlight/);
  assert.doesNotMatch(android, /Upload Android bundle to Play Internal/);
});

test('Android publication uses temporary app-scoped Google credentials only in its publish job', async () => {
  const workflow = await readRepositoryFile('.github/workflows/mobile-release.yml');
  const publish = readWorkflowJob(workflow, 'publish_android', 'report-play-blocked');
  assert.equal((workflow.match(/id-token: write/g) || []).length, 1);
  assert.match(publish, /permissions:\s+contents: read\s+id-token: write/);
  assert.match(publish, /google-github-actions\/auth@7c6bc770dae815cd3e89ee6cdf493a5fab2cc093/);
  assert.match(
    publish,
    /workload_identity_provider: \$\{\{ vars\.GOOGLE_PLAY_WORKLOAD_IDENTITY_PROVIDER \}\}/,
  );
  assert.match(publish, /service_account: \$\{\{ vars\.GOOGLE_PLAY_SERVICE_ACCOUNT \}\}/);
  assert.match(publish, /create_credentials_file: true/);
  assert.match(
    publish,
    /serviceAccountJson: \$\{\{ steps\.google-auth\.outputs\.credentials_file_path \}\}/,
  );
  assert.ok(publish.indexOf('actions/checkout@') < publish.indexOf('google-github-actions/auth@'));
  assert.doesNotMatch(workflow, /serviceAccountJsonPlainText|GOOGLE_PLAY_SERVICE_ACCOUNT_JSON/);
  assert.match(publish, /packageName: com\.procuremate\.app/);
  assert.match(publish, /track: internal/);
});

test('automatic Android release retains its artifact before reporting missing Play configuration', async () => {
  const workflow = await readRepositoryFile('.github/workflows/mobile-release.yml');
  const ios = readWorkflowJob(workflow, 'ios', 'android');
  const android = readWorkflowJob(workflow, 'android', 'upload_ios');
  const publishIos = readWorkflowJob(workflow, 'publish_ios', 'publish_android');
  const blocked = workflow.slice(workflow.indexOf('\n  report-play-blocked:'));
  const artifact = android.indexOf('name: procuremate-android-aab');
  assert.ok(artifact >= 0);
  assert.match(blocked, /GOOGLE_PLAY_WORKLOAD_IDENTITY_PROVIDER/);
  assert.match(blocked, /GOOGLE_PLAY_SERVICE_ACCOUNT/);
  assert.match(blocked, /needs\.publish_ios\.result == 'success'/);
  assert.match(publishIos, /needs\.preflight\.outputs\.ios_upload == 'true'/);
  assert.doesNotMatch(ios, /play_blocked|GOOGLE_PLAY_/);
});

test('mobile store versions are stable semantic versions without legacy branch fallbacks', () => {
  const script = path.join(repositoryRoot, 'apps/mobile/scripts/resolve-release-version.mjs');
  const valid = spawnSync(process.execPath, [script, '1.0.0'], { encoding: 'utf8' });
  assert.equal(valid.status, 0, valid.stderr);
  assert.equal(valid.stdout, '1.0.0');
  for (const value of ['main', 'mobile-v1.0.0', '01.0.0', '1.0.0-beta.1']) {
    const invalid = spawnSync(process.execPath, [script, value], { encoding: 'utf8' });
    assert.notEqual(invalid.status, 0, value);
  }
});

test('iOS release rejects profiles for other apps, teams, devices, or expired releases', async () => {
  const workflow = await readRepositoryFile('.github/workflows/mobile-release.yml');
  const validation = workflow.match(/python3 - <<'PY'\r?\n([\s\S]*?)\r?\n          PY/);
  assert.ok(validation, 'release must validate its downloaded provisioning profile');
  const program = validation[1].replace(/^ {10}/gm, '');
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), 'procuremate-signing-'));
  const prepareAndValidate = `
import datetime, json, os, pathlib, plistlib, sys
case = json.loads(sys.stdin.read())
profile = {
  'TeamIdentifier': ['TEAM123456'],
  'UUID': 'fdbc4347-3b8e-49dc-8416-5ccd21df7c5b',
  'ExpirationDate': datetime.datetime.now() + datetime.timedelta(days=30),
  'Entitlements': {'application-identifier': 'TEAM123456.com.procuremate.app', 'get-task-allow': False},
}
profile.update(case.get('profile', {}))
profile['Entitlements'].update(case.get('entitlements', {}))
if case.get('expired'):
  profile['ExpirationDate'] = datetime.datetime.now() - datetime.timedelta(days=1)
pathlib.Path(os.environ['RUNNER_TEMP'], 'profile.plist').write_bytes(plistlib.dumps(profile))
exec(${JSON.stringify(program)})
`;
  try {
    const cases = [
      [{}, true],
      [{ profile: { TeamIdentifier: ['OTHERTEAM1'] } }, false],
      [{ entitlements: { 'application-identifier': 'TEAM123456.com.other.app' } }, false],
      [{ entitlements: { 'get-task-allow': true } }, false],
      [{ profile: { ProvisionedDevices: ['test-device'] } }, false],
      [{ profile: { ProvisionsAllDevices: true } }, false],
      [{ expired: true }, false],
    ];
    for (const [fixture, accepted] of cases) {
      const result = spawnSync(
        process.platform === 'win32' ? 'python' : 'python3',
        ['-c', prepareAndValidate],
        {
          input: JSON.stringify(fixture),
          encoding: 'utf8',
          env: {
            ...process.env,
            RUNNER_TEMP: fixtureRoot,
            APPLE_TEAM_ID: 'TEAM123456',
            GITHUB_OUTPUT: path.join(fixtureRoot, 'output'),
          },
        },
      );
      assert.equal(result.error, undefined);
      assert.equal(result.status === 0, accepted, result.stderr || JSON.stringify(fixture));
    }
    assert.equal(
      (await readFile(path.join(fixtureRoot, 'output'), 'utf8')).replaceAll('\r\n', '\n'),
      'profile_uuid=fdbc4347-3b8e-49dc-8416-5ccd21df7c5b\n',
    );
    const ios = readWorkflowJob(workflow, 'ios', 'android');
    assert.match(ios, /'PROVISIONING_PROFILE_SPECIFIER' => ENV.fetch\('PROFILE_UUID'\)/);
    assert.match(ios, /<key>provisioningProfiles<\/key><dict>/);
    assert.match(ios, /<key>com.procuremate.app<\/key><string>\$\{PROFILE_UUID\}<\/string>/);
    assert.doesNotMatch(ios, /PROVISIONING_PROFILE_SPECIFIER=/);
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test('device artifacts contain JavaScript and match the runtime that installs them', async () => {
  const workflow = await readRepositoryFile('.github/workflows/mobile-ci.yml');
  const android = readWorkflowJob(workflow, 'e2e-android', 'e2e-ios');
  const ios = readWorkflowJob(workflow, 'e2e-ios', 'report-scheduled-failure');
  assert.match(android, /arch: x86_64/);
  assert.match(android, /adb install -r "\$RUNNER_TEMP\/apk\/app-release\.apk"/);
  assert.match(ios, /-configuration Release -sdk iphonesimulator/);
  assert.match(ios, /test -s .*Release-iphonesimulator\/ProcureMate\.app\/main\.jsbundle/);
  assert.match(ios, /simctl install[\s\S]*Products\/Release-iphonesimulator\/ProcureMate\.app/);
  assert.doesNotMatch(ios, /Debug-iphonesimulator|-configuration Debug/);
});

test('device journeys run in CI and say so honestly when they are skipped', async () => {
  const workflow = await readRepositoryFile('.github/workflows/mobile-ci.yml');

  assert.match(workflow, /Mobile E2E \(Android emulator\)/);
  assert.match(workflow, /Mobile E2E \(iOS simulator\)/);
  assert.equal(
    (workflow.match(/node apps\/mobile\/scripts\/run-device-journeys.mjs/g) ?? []).length,
    2,
  );

  // Missing credentials must skip loudly, never look like a pass.
  assert.match(workflow, /A skip is not a pass/);
});

test('device writes use a named fixture and credentials reach Maestro', async () => {
  const workflow = await readRepositoryFile('.github/workflows/mobile-ci.yml');
  const android = readWorkflowJob(workflow, 'e2e-android', 'e2e-ios');
  const ios = readWorkflowJob(workflow, 'e2e-ios', 'report-scheduled-failure');
  for (const job of [android, ios]) {
    assert.match(job, /MAESTRO_E2E_EMAIL: \$\{\{ secrets\.MOBILE_E2E_EMAIL \}\}/);
    assert.match(job, /MAESTRO_E2E_PASSWORD: \$\{\{ secrets\.MOBILE_E2E_PASSWORD \}\}/);
    assert.match(job, /MAESTRO_E2E_ITEM_ID: \$\{\{ vars\.MOBILE_E2E_ITEM_ID \}\}/);
    assert.match(job, /MAESTRO_E2E_ROOM_ID: \$\{\{ vars\.MOBILE_E2E_ROOM_ID \}\}/);
  }
  assert.match(ios, /needs: \[creds, e2e-android\]/);
  const count = await readRepositoryFile('apps/mobile/e2e/flows/04-correct-count-and-undo.yaml');
  assert.ok(count.indexOf("assertVisible: '10 .*on hand'") < count.indexOf("tapOn: 'Save count'"));
  assert.match(count, /visible: 'Mobile E2e Stock'/);
  assert.match(count, /text: 'Undo this change'/);
  assert.match(count, /- stopApp[\s\S]*visible: '10 .*on hand'/);
  const qr = await readRepositoryFile('apps/mobile/e2e/flows/05-room-qr-persistence.yaml');
  assert.match(qr, /visible: 'Mobile E2E room'/);
  assert.match(qr, /tapOn: 'Disable code'[\s\S]*tapOn: 'Enable code'/);
  assert.match(qr, /- stopApp[\s\S]*visible: 'Ready to scan'/);
});

test('native parity audit accounts for every production route and reports release gates honestly', () => {
  const result = spawnSync(
    process.execPath,
    ['apps/mobile/scripts/audit-native-parity.mjs', '--json'],
    { cwd: repositoryRoot, encoding: 'utf8' },
  );

  assert.equal(result.status, 0, result.stderr || result.stdout);
  const report = JSON.parse(result.stdout);
  // Revision five removes the separate audit route and adds seven native
  // destinations: suppliers, team, billing, rules, locations, stock limits,
  // and workspace settings. PM-524 adds standalone AI usage. Restock adds
  // Compare stores and Checkout; the item's buying section and the Buy tab's
  // new sections live inside existing routes. PM-532/546 adds camera setup.
  // Every route must remain accounted for below.
  assert.equal(report.routeCount, 57);
  assert.deepEqual(report.missingRoutes, []);
  assert.deepEqual(report.missingLedgerFiles, []);
  assert.deepEqual(report.unexpectedRoutes, []);
  assert.deepEqual(report.deadControls, []);
  assert.deepEqual(report.orphanProductionModules, []);
  assert.deepEqual(report.prohibitedRuntime, []);
  assert.deepEqual(report.placeholderRoutes, []);
  assert.deepEqual(report.unaccountedPlaceholders, []);
  assert.ok(report.controlCount >= 150);
  assert.ok(report.routeActionCount > 0);
  assert.ok(report.handoffCount > 0);
  assert.equal(report.releaseReady, false);
  // Capture, invoice intake and native crash reporting are built and consumed.
  // Account deletion still needs its approved database and fulfilment process.
  // Signed-store credentials and physical-device acceptance are also outstanding.
  assert.deepEqual(report.gatedSections, [
    'phone-camera-setup',
    'account-deletion',
    'store-release',
  ]);

  const sectionGateOnly = auditNativeParity({ gates: [] });
  assert.equal(sectionGateOnly.releaseReady, true);
  // Scan can now commit a confirmed count and receiving can check a delivery in,
  // so neither may keep reporting itself incomplete.
  assert.ok(!sectionGateOnly.incompleteSections.includes('scan'));
  assert.ok(!sectionGateOnly.incompleteSections.includes('receiving'));
  // Track no longer reports itself incomplete: reviewing a detection was the one
  // control it withheld, and that went back to the web with the rest of the
  // review queue rather than remaining work owed here.
  assert.ok(!sectionGateOnly.incompleteSections.includes('track'));
  // Invoice files are persisted before upload and replayed under one stable,
  // tenant-scoped identity, so invoices no longer report an offline gap.
  assert.ok(!sectionGateOnly.incompleteSections.includes('invoices'));
});

test('native parity audit rejects no-op controls and prohibited web runtimes', async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), 'procuremate-native-parity-'));
  const fixtureMobileRoot = path.join(fixtureRoot, 'apps/mobile');
  await mkdir(path.join(fixtureMobileRoot, 'app'), { recursive: true });
  await mkdir(path.join(fixtureMobileRoot, 'src'), { recursive: true });
  await writeFile(
    path.join(fixtureMobileRoot, 'package.json'),
    JSON.stringify({ dependencies: { '@capacitor/core': '1.0.0' } }),
  );
  await writeFile(path.join(fixtureMobileRoot, 'support.js'), 'export default {};');
  await writeFile(
    path.join(fixtureMobileRoot, 'src/escape.jsx'),
    `export { default } from 'react-dom';
     const capacitor = require('@capacitor/core');
     const lazy = import(\`next/navigation\`);
     const css = import(\`./bad.css\`);
     export { capacitor, css, lazy };`,
  );
  await writeFile(
    path.join(fixtureMobileRoot, 'src/safe.ts'),
    `const window = { value: 1 };
     const object = { window: window.value };
     export { object, window };`,
  );
  await writeFile(
    path.join(fixtureMobileRoot, 'src/mixed-globals.ts'),
    `function shadow(window) { return window; }
     function leaked() { return window.location; }
     const first = globalThis.document;
     const second = global.localStorage;
     const third = self.sessionStorage;
     const fourth = globalThis['window'];
     export { first, fourth, leaked, second, shadow, third };`,
  );
  await writeFile(
    path.join(fixtureMobileRoot, 'src/safe-global.ts'),
    `function safe(globalThis) { return globalThis.window; }
     function nested() {
       if (true) { var document = { title: 'safe' }; }
       return document.title;
     }
     export { nested, safe };`,
  );
  await writeFile(
    path.join(fixtureMobileRoot, 'src/safe-controls.tsx'),
    `import { Link } from 'expo-router';
     import { Pressable } from 'react-native';
     export function Safe({ enabled, handle }) {
       return <>
         <Pressable onPress={enabled ? handle : undefined} />
         <Pressable onLongPress={handle} />
         <Link accessibilityRole="link" href="/home" />
       </>;
     }`,
  );
  await writeFile(
    path.join(fixtureMobileRoot, 'app/index.tsx'),
    `import WebView from 'react-native-webview';
     import { Link } from 'expo-router';
     import { Pressable, View } from 'react-native';
     export default function Broken() {
       window.location.assign('/inventory');
       return <>
         <Pressable onPress={() => {}} />
         <Pressable onPress={null} />
         <Pressable onPress={() => void 0} />
         <View accessibilityRole="button" />
         <Link href="" />
       </>;
     }`,
  );

  try {
    const report = auditNativeParity({
      gates: [],
      mobileRoot: fixtureMobileRoot,
      repositoryRoot: fixtureRoot,
      sections: [
        {
          key: 'fixture',
          routes: ['apps/mobile/app/index.tsx'],
          controls: ['broken pressable'],
          backendSources: ['apps/mobile/app/index.tsx'],
          capability: null,
          roles: ['fixture'],
          offline: 'fixture',
          qaEvidence: ['apps/mobile/app/index.tsx'],
          requiredControls: [],
          state: 'complete',
        },
      ],
    });

    assert.equal(report.deadControls.length, 5);
    assert.ok(
      report.deadControls.every((finding) => /action handler|href destination/.test(finding)),
    );
    assert.equal(report.prohibitedRuntime.length, 13);
    assert.ok(report.prohibitedRuntime.some((finding) => finding.includes('@capacitor/core')));
    assert.ok(report.prohibitedRuntime.some((finding) => finding.includes('react-dom')));
    assert.ok(report.prohibitedRuntime.some((finding) => finding.includes('next/navigation')));
    assert.ok(report.prohibitedRuntime.some((finding) => finding.includes('./bad.css')));
    assert.ok(report.prohibitedRuntime.some((finding) => finding.includes('globalThis')));
    assert.ok(report.prohibitedRuntime.some((finding) => finding.includes("globalThis['window']")));
    assert.ok(report.prohibitedRuntime.some((finding) => finding.includes('global.localStorage')));
    assert.ok(report.prohibitedRuntime.some((finding) => finding.includes('self.sessionStorage')));
    assert.ok(report.prohibitedRuntime.some((finding) => finding.includes('react-native-webview')));
    assert.ok(report.prohibitedRuntime.some((finding) => finding.includes("DOM global 'window'")));
    assert.ok(report.prohibitedRuntime.some((finding) => finding.includes('support.js')));
    assert.ok(report.prohibitedRuntime.every((finding) => !finding.includes('safe-global.ts')));
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});

test('native parity audit rejects an unreferenced production source module', async () => {
  const fixtureRoot = await mkdtemp(path.join(tmpdir(), 'procuremate-native-orphan-'));
  const fixtureMobileRoot = path.join(fixtureRoot, 'apps/mobile');
  await mkdir(path.join(fixtureMobileRoot, 'app'), { recursive: true });
  await mkdir(path.join(fixtureMobileRoot, 'src/lib'), { recursive: true });
  await writeFile(path.join(fixtureMobileRoot, 'package.json'), JSON.stringify({}));
  await writeFile(
    path.join(fixtureMobileRoot, 'app/index.tsx'),
    `import { used } from '../src/lib/used';
     export default function Route() { return used; }`,
  );
  await writeFile(path.join(fixtureMobileRoot, 'src/lib/used.ts'), `export const used = null;`);
  await writeFile(path.join(fixtureMobileRoot, 'src/lib/orphan.ts'), `export const orphan = true;`);
  await writeFile(
    path.join(fixtureMobileRoot, 'src/lib/contracts.type-test.ts'),
    `export const compileTimeContract = true;`,
  );

  try {
    const report = auditNativeParity({
      gates: [],
      mobileRoot: fixtureMobileRoot,
      repositoryRoot: fixtureRoot,
      sections: [
        {
          key: 'fixture',
          routes: ['apps/mobile/app/index.tsx'],
          controls: ['fixture entry'],
          backendSources: ['apps/mobile/src/lib/used.ts'],
          capability: null,
          roles: ['fixture'],
          offline: 'fixture',
          qaEvidence: ['apps/mobile/app/index.tsx'],
          requiredControls: [],
          state: 'complete',
        },
      ],
    });

    assert.deepEqual(report.orphanProductionModules, ['apps/mobile/src/lib/orphan.ts']);
    assert.equal(report.releaseReady, false);
  } finally {
    await rm(fixtureRoot, { recursive: true, force: true });
  }
});
