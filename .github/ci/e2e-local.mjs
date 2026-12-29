// Run the PR application against its own migrated Supabase, never CI's hosted secrets.
import { execFileSync, spawn } from 'node:child_process';
import {
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  writeFileSync,
} from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { randomBytes, randomUUID } from 'node:crypto';

const root = fileURLToPath(new URL('../../', import.meta.url));
export const CLI_VERSION = '2.109.1';

export function localEnvironment(source) {
  // No provider credentials, hosted DB URLs, deployment bypasses or dotenv inheritance.
  const allowed =
    /^(PATH|PATHEXT|SYSTEMROOT|WINDIR|SYSTEMDRIVE|COMSPEC|USERPROFILE|HOMEDRIVE|HOMEPATH|HOME|APPDATA|LOCALAPPDATA|TEMP|TMP|TMPDIR|CI|GITHUB_ACTIONS|GITHUB_RUN_ID|GITHUB_RUN_ATTEMPT|GITHUB_REPOSITORY|GITHUB_TOKEN|PLAYWRIGHT_BROWSERS_PATH)$/i;
  return Object.fromEntries(Object.entries(source).filter(([key]) => allowed.test(key)));
}

export function stockFixtureEnvironment(environment) {
  const target = new URL(environment.NEXT_PUBLIC_SUPABASE_URL);
  if (
    environment.QA_REQUIRE_LOCAL !== '1' ||
    target.protocol !== 'http:' ||
    !['127.0.0.1', 'localhost'].includes(target.hostname)
  )
    throw new Error('Stock activation tests require the owned disposable local backend');
  return { POS_STOCK_ACTIVATION_ENABLED: 'true' };
}

export function gmailFixtureEnvironment(environment) {
  const target = new URL(environment.NEXT_PUBLIC_SUPABASE_URL);
  if (
    environment.QA_REQUIRE_LOCAL !== '1' ||
    target.protocol !== 'http:' ||
    !['localhost', '127.0.0.1'].includes(target.hostname)
  )
    throw new Error('Gmail fixture requires an owned local browser target');
  return {
    QA_GMAIL_FIXTURE: '1',
    ANTHROPIC_API_KEY: 'local-only-invoice-fixture',
    ANTHROPIC_PRIMARY_MODEL: 'claude-sonnet-4-6',
    ANTHROPIC_VISION_MODEL: 'claude-sonnet-4-6',
    GMAIL_MAILBOX_ENABLED: 'true',
    GMAIL_MAILBOX_ISOLATED_PROJECT: 'true',
    GMAIL_CAPTURE_ENABLED: 'true',
    GMAIL_MAILBOX_CLIENT_ID: 'local-only-gmail-client',
    GMAIL_MAILBOX_CLIENT_SECRET: 'local-only-gmail-secret',
    SOURCE_CREDENTIAL_ACTIVE_KEY_ID: 'local-only',
    SOURCE_CREDENTIAL_KEYS: JSON.stringify({ 'local-only': randomBytes(32).toString('base64') }),
    NODE_OPTIONS: sourceFixturePreload(),
  };
}

export function cloverFixtureEnvironment(environment) {
  const target = new URL(environment.NEXT_PUBLIC_SUPABASE_URL);
  if (
    environment.QA_REQUIRE_LOCAL !== '1' ||
    target.protocol !== 'http:' ||
    !['localhost', '127.0.0.1'].includes(target.hostname)
  )
    throw new Error('Clover fixture requires an owned local browser target');
  return {
    QA_CLOVER_FIXTURE: '1',
    CLOVER_SOURCE_ENABLED: 'true',
    CLOVER_CAPTURE_ENABLED: 'true',
    CLOVER_ENVIRONMENT: 'sandbox',
    CLOVER_CLIENT_ID: 'local-only-clover-client',
    CLOVER_CLIENT_SECRET: 'local-only-clover-secret',
    NODE_OPTIONS: sourceFixturePreload(),
  };
}

export function assertLocalStatus(status, port) {
  for (const [key, expectedPort] of [
    ['API_URL', port],
    ['DB_URL', port + 1],
  ]) {
    const url = new URL(status[key]);
    if (!['localhost', '127.0.0.1'].includes(url.hostname) || Number(url.port) !== expectedPort)
      throw new Error(`Disposable Supabase ${key} does not match the owned local ports`);
  }
  if (!status.ANON_KEY || !status.SERVICE_ROLE_KEY) throw new Error('Local Supabase keys missing');
}

export function squareFixtureEnvironment(environment) {
  const target = new URL(environment.NEXT_PUBLIC_SUPABASE_URL);
  if (
    environment.QA_REQUIRE_LOCAL !== '1' ||
    target.protocol !== 'http:' ||
    !['localhost', '127.0.0.1'].includes(target.hostname)
  )
    throw new Error('Square fixture requires owned local backend');
  return {
    QA_SQUARE_FIXTURE: '1',
    SQUARE_SOURCE_ENABLED: 'true',
    SQUARE_CAPTURE_ENABLED: 'true',
    SQUARE_ENVIRONMENT: 'sandbox',
    SQUARE_CLIENT_ID: 'local-only-square-client',
    SQUARE_CLIENT_SECRET: 'local-only-square-secret',
    SQUARE_WEBHOOK_URL: 'https://square-fixture.example.test/api/pos/square/events',
    SQUARE_WEBHOOK_SIGNATURE_KEY: 'local-only-square-signature',
    NODE_OPTIONS: sourceFixturePreload(),
  };
}

function sourceFixturePreload() {
  return `--max-old-space-size=5120 --require="${path.join(root, 'apps/web/tests/e2e/fixtures/source-providers.cjs').replaceAll('\\', '/')}"`;
}

export function assertMigrationVersions(files, applied) {
  const expected = files.map((name) => name.split('_')[0]).sort();
  if (JSON.stringify(expected) !== JSON.stringify([...applied].sort()))
    throw new Error('Disposable database migration ledger differs from this checkout');
}

async function freePort(port) {
  await new Promise((resolve, reject) => {
    const server = createServer();
    server.once('error', reject);
    server.listen(port, () => server.close(resolve));
  });
}

function run(command, args, options = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, { windowsHide: true, ...options });
    let stdout = '',
      stderr = '';
    child.stdout?.on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on('data', (chunk) => {
      stderr += chunk;
    });
    child.once('error', reject);
    child.once('exit', (code) => resolve({ code, stdout, stderr }));
  });
}

export async function main(args) {
  const env = localEnvironment(process.env);
  const version = execFileSync('supabase', ['--version'], {
    env,
    encoding: 'utf8',
    windowsHide: true,
  }).trim();
  if (version !== CLI_VERSION) throw new Error(`Use Supabase CLI ${CLI_VERSION}; found ${version}`);
  for (const directory of [root, path.join(root, 'apps/web')]) {
    for (const file of [
      '.env',
      '.env.local',
      '.env.development',
      '.env.development.local',
      '.env.test',
      '.env.test.local',
    ]) {
      if (existsSync(path.join(directory, file)))
        throw new Error(
          `Disposable E2E refuses dotenv files in ${directory}; use a clean worktree`,
        );
    }
  }
  // Check every exposed port before creating anything. A collision fails, never reuses a server.
  const port = 15431;
  const appPort = 3317;
  for (const p of [appPort, port, port + 1, port + 2, port + 3, port + 4, port + 5])
    await freePort(p);
  const id = `pmv2-e2e-${randomUUID().slice(0, 12)}`;
  const workdir = mkdtempSync(path.join(tmpdir(), 'pmv2-e2e-'));
  const supabaseDir = path.join(workdir, 'supabase');
  mkdirSync(supabaseDir);
  const existing = execFileSync(
    'docker',
    ['ps', '-a', '--filter', `label=com.supabase.cli.project=${id}`, '--format', '{{.ID}}'],
    { env, encoding: 'utf8', windowsHide: true },
  ).trim();
  if (existing) throw new Error('Disposable project unexpectedly already exists');
  let config = readFileSync(path.join(root, 'supabase/config.toml'), 'utf8')
    .replace(/^project_id = .+$/m, `project_id = "${id}"`)
    // Reproduce this existing project's verified pre-migration defaults, also
    // used by supabase-stubs.sql. All migration REVOKEs run afterwards. CLI
    // 2.106+ otherwise starts with different defaults from the April project.
    // This is local fixture configuration only, never a hosted setting change.
    .replace('[api]', '[api]\nauto_expose_new_tables = true')
    .replace(/port = 54321/, `port = ${port}`)
    .replace(/port = 54322/, `port = ${port + 1}`)
    .replace(/shadow_port = 54320/, `shadow_port = ${port + 2}`)
    .replaceAll('http://localhost:3000', `http://localhost:${appPort}`)
    .replace(/"env\(SUPABASE_AUTH_GOOGLE_[A-Z_]+\)"/g, '""');
  config += `\n[studio]\nenabled = false\n[analytics]\nenabled = false\n[edge_runtime]\nenabled = false\n[inbucket]\nenabled = true\nport = ${port + 3}\nsmtp_port = ${port + 4}\npop3_port = ${port + 5}\n[db.seed]\nenabled = false\n`;
  if (!config.includes(`project_id = "${id}"`) || !config.includes(`port = ${port}`))
    throw new Error('Could not bind the copied config to the owned disposable project');
  writeFileSync(path.join(supabaseDir, 'config.toml'), config);
  cpSync(path.join(root, 'supabase/migrations'), path.join(supabaseDir, 'migrations'), {
    recursive: true,
  });
  cpSync(path.join(root, 'supabase/templates'), path.join(supabaseDir, 'templates'), {
    recursive: true,
  });
  const migrations = readdirSync(path.join(supabaseDir, 'migrations'))
    .filter((file) => file.endsWith('.sql'))
    .sort();
  const receipt = {
    project: id,
    workdir,
    api: `http://localhost:${port}`,
    app: `http://localhost:${appPort}`,
    migrationCount: migrations.length,
  };
  writeFileSync(path.join(workdir, 'ownership.json'), JSON.stringify(receipt, null, 2));
  process.stdout.write(`Disposable E2E target: ${JSON.stringify(receipt)}\n`);
  try {
    // start creates a new stack and applies the copied migrations; no reset/link/push command.
    const start = await run(
      'supabase',
      ['start', '--workdir', workdir, '-x', 'studio,meta,analytics,vector,edge-runtime'],
      { env, timeout: 600_000 },
    );
    if (start.code !== 0) {
      const safeError = start.stderr
        .replace(/eyJ[A-Za-z0-9_.-]+/g, '[redacted JWT]')
        .replace(/sb_(?:secret|publishable)_[A-Za-z0-9_.-]+/g, '[redacted key]')
        .replace(/postgres(?:ql)?:\/\/[^@\s]+@/g, 'postgresql://[redacted]@');
      throw new Error(`Disposable Supabase start failed:\n${safeError.slice(-14000)}`);
    }
    const status = JSON.parse(
      execFileSync('supabase', ['status', '--workdir', workdir, '-o', 'json'], {
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      }),
    );
    assertLocalStatus(status, port);
    const ledger = execFileSync(
      'docker',
      [
        'exec',
        `supabase_db_${id}`,
        'psql',
        '-U',
        'postgres',
        '-d',
        'postgres',
        '-At',
        '-c',
        'select version from supabase_migrations.schema_migrations order by version',
      ],
      { env, encoding: 'utf8', windowsHide: true },
    )
      .trim()
      .split(/\r?\n/);
    assertMigrationVersions(migrations, ledger);
    const permissions = execFileSync(
      'docker',
      [
        'exec',
        `supabase_db_${id}`,
        'psql',
        '-U',
        'postgres',
        '-d',
        'postgres',
        '-At',
        '-c',
        `select
      has_table_privilege('service_role','public.inventory_changes','SELECT')
      and not has_table_privilege('authenticated','public.inventory_changes','INSERT,UPDATE,DELETE')
      and not has_table_privilege('authenticated','public.users','INSERT')
      and not has_function_privilege('service_role','public.load_spend_metrics_v1(uuid,jsonb)','EXECUTE')
      and (select relrowsecurity from pg_class where oid='public.inventory_changes'::regclass)`,
      ],
      { env, encoding: 'utf8', windowsHide: true },
    ).trim();
    if (permissions !== 't')
      throw new Error('Disposable schema lost an expected migration permission boundary');
    process.stdout.write(
      `Verified all ${migrations.length} checkout migrations on ${id}; real Auth/REST/Storage enabled.\n`,
    );
    const browserEnv = {
      ...env,
      CI: '1',
      NODE_OPTIONS: '--max-old-space-size=5120',
      NEXT_PUBLIC_SUPABASE_URL: receipt.api,
      NEXT_PUBLIC_SUPABASE_ANON_KEY: status.ANON_KEY,
      SUPABASE_SERVICE_ROLE_KEY: status.SERVICE_ROLE_KEY,
      NEXT_PUBLIC_APP_URL: receipt.app,
      PLAYWRIGHT_LOCAL_PORT: String(appPort),
      QA_REQUIRE_LOCAL: '1',
      QA_USER_PASSWORD: `Qa-${randomUUID()}-1a!`,
      NEXT_TELEMETRY_DISABLED: '1',
    };
    Object.assign(browserEnv, gmailFixtureEnvironment(browserEnv));
    Object.assign(browserEnv, cloverFixtureEnvironment(browserEnv));
    Object.assign(browserEnv, squareFixtureEnvironment(browserEnv));
    Object.assign(browserEnv, stockFixtureEnvironment(browserEnv));
    const result = await run(
      process.execPath,
      [path.join(root, 'node_modules/@playwright/test/cli.js'), 'test', ...args],
      { cwd: path.join(root, 'apps/web'), env: browserEnv, stdio: 'inherit', timeout: 31 * 60_000 },
    );
    if (result.code !== 0)
      throw new Error(`Playwright failed (exit ${result.code}); see its report`);
  } finally {
    // Only the randomly named stack created above. Keep volumes for diagnosis; no shared cleanup.
    const stopped = await run('supabase', ['stop', '--workdir', workdir, '--project-id', id], {
      env,
      timeout: 120_000,
    });
    if (stopped.code !== 0)
      throw new Error(`Could not stop owned local stack ${id}; inspect it explicitly`);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main(process.argv.slice(2)).catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
