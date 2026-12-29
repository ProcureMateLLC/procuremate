#!/usr/bin/env node
/**
 * Cross-platform pgTAP runner for the local Supabase database.
 *
 * The repo's SQL tests already assume Supabase's Docker-backed local Postgres.
 * Instead of requiring a host `bash` and host `psql`, copy the test files into
 * the running DB container and execute `psql` there. That keeps `npm run
 * db:test` working on Windows as well as Unix-like hosts.
 */
import { readdirSync } from 'node:fs';
import { posix, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const projectRoot = process.cwd();
const testsDir = resolve(projectRoot, 'supabase/tests');
const containerRoot = '/tmp/procuremate-db-test';
const containerTestsDir = `${containerRoot}/supabase/tests`;
const dbUrl = 'postgresql://postgres:postgres@localhost:5432/postgres';
const dockerPublishFilter = 'publish=54322';
const npxBin = process.platform === 'win32' ? 'npx.cmd' : 'npx';

function fail(message) {
  console.error(`[db-test] ${message}`);
  process.exit(1);
}

function run(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: projectRoot,
    encoding: 'utf8',
    stdio: 'inherit',
    ...options,
  });
  if (result.error) {
    fail(`${command} failed to start: ${result.error.message}`);
  }
  if ((result.status ?? 1) !== 0) {
    process.exit(result.status ?? 1);
  }
}

function capture(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: projectRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10000,
    ...options,
  });
  if (result.error) {
    fail(`${command} failed to start: ${result.error.message}`);
  }
  if ((result.status ?? 1) !== 0) {
    const stderr = result.stderr?.trim();
    fail(stderr || `${command} ${args.join(' ')} failed with exit ${result.status ?? 1}`);
  }
  return result.stdout.trim();
}

function sleep(milliseconds) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds);
}

function ensureDocker() {
  const result = spawnSync('docker', ['info'], {
    cwd: projectRoot,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 10000,
  });
  if (result.error || (result.status ?? 1) !== 0) {
    const detail = result.stderr?.trim() || result.error?.message || 'docker is unavailable';
    fail(
      'Docker is required for the local Supabase DB. Start Docker Desktop and wait for the Linux engine to be ready.\n' +
        detail,
    );
  }
}

function findDbContainerId() {
  const id = capture('docker', ['ps', '--filter', dockerPublishFilter, '--format', '{{.ID}}']);
  if (!id) {
    fail('could not find the local Supabase Postgres container on port 54322 after reset');
  }
  return id.split(/\r?\n/, 1)[0];
}

function waitForContainerDatabase(containerId) {
  for (let attempt = 0; attempt < 15; attempt += 1) {
    const result = spawnSync(
      'docker',
      ['exec', containerId, 'pg_isready', '-h', 'localhost', '-p', '5432'],
      {
        cwd: projectRoot,
        encoding: 'utf8',
        stdio: 'ignore',
        timeout: 10000,
      },
    );
    if ((result.status ?? 1) === 0) return;
    sleep(1000);
  }
  fail('the local Supabase Postgres container did not become ready in time');
}

function execSqlFile(containerId, file) {
  const result = spawnSync(
    'docker',
    ['exec', '-w', containerRoot, containerId, 'psql', dbUrl, '-v', 'ON_ERROR_STOP=1', '-f', file],
    {
      cwd: projectRoot,
      encoding: 'utf8',
      stdio: 'inherit',
    },
  );
  return result.status ?? 1;
}

ensureDocker();

console.log('[db-test] resetting local DB to apply all migrations...');
run(npxBin, ['supabase', 'db', 'reset', '--local', '--no-seed']);

const containerId = findDbContainerId();
waitForContainerDatabase(containerId);

console.log('[db-test] staging SQL test files in the DB container...');
run('docker', [
  'exec',
  containerId,
  'sh',
  '-lc',
  `rm -rf ${containerRoot} && mkdir -p ${containerTestsDir}`,
]);
run('docker', ['cp', testsDir, `${containerId}:${posix.join(containerRoot, 'supabase')}`]);

console.log('[db-test] loading test setup...');
if (execSqlFile(containerId, 'supabase/tests/setup.sql') !== 0) {
  process.exit(1);
}

let failed = false;
const testFiles = readdirSync(testsDir)
  .filter((name) => name.endsWith('.test.sql') || name.endsWith('_test.sql'))
  .sort((a, b) => a.localeCompare(b));

for (const name of testFiles) {
  console.log(`[db-test] running supabase/tests/${name}`);
  const status = execSqlFile(containerId, `supabase/tests/${name}`);
  if (status !== 0) failed = true;
  waitForContainerDatabase(containerId);
}

process.exit(failed ? 1 : 0);
