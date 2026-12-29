-- PM-602: retain an observed capture failure independently of the last good frame.
-- Nullable, with no default/backfill/index: existing cameras remain unchanged.
-- ADD COLUMN takes a brief table lock but does not rewrite camera rows.
-- Reversal: remove application readers/writers, then DROP COLUMN in a new
-- migration. That discards recorded failure timestamps, not camera ownership.
begin;
set local lock_timeout = '10s';

alter table public.cameras add column last_capture_failure_at timestamptz;

comment on column public.cameras.last_capture_failure_at is
  'Server receipt time of the latest reported capture failure. A newer last_seen_at supersedes it. Failure reporting preserves last_seen_at, agent_ref and status.';

commit;
