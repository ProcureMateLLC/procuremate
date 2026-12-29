import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { REVIEWABLE_REASONS } from '@/lib/review/add-to-room';

// These migrations use simple reason identifiers; historical SQL is commentary.
function stripSqlComments(sql: string): string {
  return sql.replace(/--[^\r\n]*|\/\*[\s\S]*?\*\//gu, ' ');
}

function readReviewableReasons(sql: string): Set<string | undefined> {
  // The opening quote belongs to this declaration's AS clause. Never scan past
  // a statement terminator to borrow a different function's body.
  const definition =
    /^\s*create\s+or\s+replace\s+function\s+camera_attribution\.require_reviewable\b[^;]*?\bas\s+(\$(?:[a-z_]\w*)?\$)([\s\S]*?)\1/imu.exec(
      stripSqlComments(sql),
    )?.[2];
  const reasons = /\bv_reason\s+not\s+in\s*\(([^)]*)\)/iu.exec(definition ?? '')?.[1];
  if (!reasons) throw new Error("Could not read require_reviewable's reason list");
  return new Set([...reasons.matchAll(/'([^']+)'/gu)].map((match) => match[1]));
}

describe('add-to-room reviewable reasons', () => {
  it('ignores historical functions and reason lists in SQL comments', () => {
    const sql = `
/*
create or replace function camera_attribution.require_reviewable(p_result uuid) returns void
language plpgsql as $$
begin
  if v_reason not in ('historical_function_reason') then raise exception 'blocked'; end if;
end $$;
*/
create or replace function camera_attribution.require_reviewable(p_result uuid) returns void
language plpgsql as $$
declare v_reason text;
begin
  -- if v_reason not in ('historical_line_reason') then raise exception 'blocked'; end if;
  /* if v_reason not in ('historical_block_reason') then raise exception 'blocked'; end if; */
  if v_reason not in ('current_reason') then raise exception 'blocked'; end if;
end $$;`;

    expect(readReviewableReasons(sql)).toEqual(new Set(['current_reason']));
  });

  it("reads a named-dollar-quoted target instead of the next function's list", () => {
    const sql = `
create or replace function camera_attribution.require_reviewable(p_result uuid) returns void
language plpgsql security definer set search_path = '' as $body$
declare v_reason text;
begin
  if v_reason not in ('new_review_reason') then raise exception 'blocked'; end if;
end $body$;

create or replace function camera_attribution.unrelated() returns void
language plpgsql as $$
declare v_reason text;
begin
  if v_reason not in ('unrelated_reason') then raise exception 'blocked'; end if;
end $$;`;

    expect(readReviewableReasons(sql)).toEqual(new Set(['new_review_reason']));
  });

  it('matches the latest migrated require_reviewable allowlist', () => {
    const migrationsDir = path.resolve(process.cwd(), '..', '..', 'supabase', 'migrations');
    const filenames = fs
      .readdirSync(migrationsDir)
      .filter((name) => name.endsWith('.sql'))
      .sort();
    let latest: { filename: string; sql: string } | undefined;
    for (const filename of filenames.reverse()) {
      const sql = stripSqlComments(fs.readFileSync(path.join(migrationsDir, filename), 'utf8'));
      if (
        /^\s*create\s+or\s+replace\s+function\s+camera_attribution\.require_reviewable\b/imu.test(
          sql,
        )
      ) {
        latest = { filename, sql };
        break;
      }
    }
    if (!latest) throw new Error('No migration defines camera_attribution.require_reviewable');

    expect(readReviewableReasons(latest.sql), latest.filename).toEqual(REVIEWABLE_REASONS);
  });
});
