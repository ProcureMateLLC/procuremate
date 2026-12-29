/**
 * Playwright global setup (PM-353): ensure the stable QA org exists, then mint
 * storageState files for one admin and one staff session so the `qa-admin` /
 * `qa-staff` projects run authenticated without any per-test login.
 *
 * Degrades gracefully: without Supabase credentials it writes EMPTY state
 * files (so project config can still load them) and leaves QA_AUTH_READY
 * unset — qa specs skip themselves instead of failing.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  ensureQaOrg,
  qaConfigured,
  sessionCookie,
  signIn,
  QA_ADMIN_EMAIL,
  QA_STAFF_EMAIL,
  QA_PASSWORD,
  qaServiceClient,
} from './helpers/qa-org';
import { assertQaSchema } from './helpers/schema-preflight';

const AUTH_DIR = join(__dirname, '.auth');
export const ADMIN_STATE = join(AUTH_DIR, 'admin.json');
export const STAFF_STATE = join(AUTH_DIR, 'staff.json');

const EMPTY_STATE = JSON.stringify({ cookies: [], origins: [] });

async function stateFor(email: string): Promise<string> {
  const session = await signIn(email, QA_PASSWORD);
  const cookie = sessionCookie(session);
  // `||` not `??`: CI's qa mode passes PLAYWRIGHT_BASE_URL as an EMPTY string (no preview,
  // no staging), and `new URL('')` throws — an empty target means "boot localhost".
  const baseURL =
    process.env.PLAYWRIGHT_BASE_URL ||
    `http://localhost:${process.env.PLAYWRIGHT_LOCAL_PORT ?? '3000'}`;
  const url = new URL(baseURL);
  return JSON.stringify(
    {
      cookies: [
        {
          name: cookie.name,
          value: cookie.value,
          domain: url.hostname,
          path: '/',
          expires: -1,
          httpOnly: false,
          secure: url.protocol === 'https:',
          sameSite: 'Lax',
        },
      ],
      origins: [],
    },
    null,
    2,
  );
}

export default async function globalSetup(): Promise<void> {
  mkdirSync(AUTH_DIR, { recursive: true });

  if (!qaConfigured()) {
    if (process.env.QA_REQUIRE_LOCAL === '1') throw new Error('Disposable QA credentials missing');
    writeFileSync(ADMIN_STATE, EMPTY_STATE);
    writeFileSync(STAFF_STATE, EMPTY_STATE);
    // eslint-disable-next-line no-console -- setup runs in node, outside the app's logger
    console.warn(
      '[global.setup] SUPABASE_SERVICE_ROLE_KEY / NEXT_PUBLIC_SUPABASE_ANON_KEY not set — ' +
        'QA org not seeded; qa-* projects will skip.',
    );
    return;
  }

  if (process.env.QA_REQUIRE_LOCAL === '1') {
    const target = new URL(process.env.NEXT_PUBLIC_SUPABASE_URL ?? '');
    if (
      target.hostname !== 'localhost' ||
      target.protocol !== 'http:' ||
      process.env.PLAYWRIGHT_BASE_URL
    )
      throw new Error('Disposable QA refuses a hosted database or deployed application');
  }
  await assertQaSchema(qaServiceClient());
  await ensureQaOrg();
  writeFileSync(ADMIN_STATE, await stateFor(QA_ADMIN_EMAIL));
  writeFileSync(STAFF_STATE, await stateFor(QA_STAFF_EMAIL));
  // Visible to worker processes: qa specs gate on this instead of erroring
  // when auth was skipped.
  process.env.QA_AUTH_READY = '1';
}
