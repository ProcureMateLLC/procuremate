import { describe, it, expect } from 'vitest';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

/**
 * The camera review gate, pinned at the one seam where it can be undone.
 *
 * HISTORY — why this file exists. `accept_vision_detection` used to contain a
 * branch that wrote inventory on model confidence ALONE:
 *
 *     if v_conf >= v_high then
 *       perform apply_inventory_change(...)      -- no human in the loop
 *
 * That branch was live (every production org sets
 * `vision.confidence_high_threshold`) and was safe only for a reason nothing in
 * the schema stated: the RPC had exactly ONE caller,
 * `app/api/camera-events/[id]/review/route.ts`, using the cookie-bound RLS
 * client, so a human had already approved by the time it ran. This test was the
 * only thing making that unstated precondition fail loudly.
 *
 * Migration 20260731011234_unify_vision_write_safety removed the branch. Both ingestion paths now share
 * one rule — a write requires `user_confirmed` — so `accept_vision_detection`
 * finally matches what `apply_inference_result` (0106) already enforced.
 *
 * The guard is KEPT anyway, deliberately. It is cheap, and a service-role
 * caller reaching this RPC is still a thing worth failing on: it would bypass
 * the `vision.accept` capability check and the org scoping that the RLS client
 * provides, even though it can no longer bypass the human. Treat a failure here
 * as "someone is about to make a machine approve stock", not merely a lint nit.
 *
 * It does NOT assert the gate is correct — row-level proof lives in
 * `supabase/tests/`. It asserts the precondition the gate's safety rests on.
 *
 * Sibling of `service-role-authorization.test.ts`, and deliberately separate:
 * that one asks "does this RLS-bypassing route identify its caller?", which a
 * cron-secret route passes while still auto-writing counts. Different question,
 * different failure.
 */

const APP_DIR = resolve(process.cwd(), 'app');
const LIB_DIR = resolve(process.cwd(), 'lib');

/** Both the RPC name and the `lib/inventory/writes.ts` wrapper around it. */
const VISION_ACCEPT = /accept_vision_detection|acceptVisionDetection/;
const SERVICE_ROLE = /createServiceRoleClient|@\/lib\/supabase\/service/;

function sourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === '__tests__' || entry.name === 'node_modules') continue;
    const p = join(dir, entry.name);
    if (entry.isDirectory()) out.push(...sourceFiles(p));
    else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) out.push(p);
  }
  return out;
}

function filesReferencing(pattern: RegExp): { path: string; src: string }[] {
  return [...sourceFiles(APP_DIR), ...sourceFiles(LIB_DIR)]
    .map((p) => ({ path: relative(process.cwd(), p), src: readFileSync(p, 'utf8') }))
    .filter(({ src }) => pattern.test(src));
}

describe('camera review gate', () => {
  it('no service-role client can reach accept_vision_detection', () => {
    // The wrapper in lib/inventory/writes.ts takes its client as an argument, so
    // "which client" is decided by the caller — which is exactly why this has to
    // be checked at the call sites rather than at the wrapper.
    const bypassing = filesReferencing(VISION_ACCEPT)
      .filter(({ src }) => SERVICE_ROLE.test(src))
      .map(({ path }) => path);

    expect(
      bypassing,
      `These files reach accept_vision_detection while also constructing a\n` +
        `service-role client:\n` +
        bypassing.map((p) => `  - ${p}`).join('\n') +
        `\n\nSince migration 20260731011234 the RPC no longer writes on confidence\n` +
        `alone, so this is no longer a "machine can approve stock" bug. It is\n` +
        `still a real one: auth.uid() is NULL under service role, so the\n` +
        `vision.accept capability check cannot pass meaningfully and the RLS org\n` +
        `scoping the cookie-bound client provides is gone. The RPC then falls into\n` +
        `its v_is_service branch, which takes the org from the event row itself\n` +
        `rather than from the caller.\n\n` +
        `If a machine ingest path is genuinely being re-added, it must carry its\n` +
        `own org scoping and authorization — the RPC will not supply them. Do not\n` +
        `widen this test to accommodate it.`,
    ).toEqual([]);
  });

  it('finds the callers it is meant to be guarding (sanity: paths resolved)', () => {
    // Without this the sweep could match nothing — a rename, a moved directory,
    // a changed alias — and the assertions above would pass over an empty set
    // forever. Same failure mode service-role-authorization.test.ts guards with
    // its own floor.
    const callers = filesReferencing(VISION_ACCEPT).map((f) => f.path);

    expect(callers.length).toBeGreaterThanOrEqual(2);
    expect(callers.some((p) => p.includes('camera-events'))).toBe(true);
  });
});
