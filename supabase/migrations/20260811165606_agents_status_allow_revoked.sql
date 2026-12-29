-- `revoke_agent` could not actually revoke anything.
--
-- 20260811152222 added the function, which sets `agents.status = 'revoked'`.
-- `agents.status` is a plain text column whose ORIGINAL definition (0088) carried
-- only a comment listing its values, so it read as free text — but a later
-- migration turned that comment into a real CHECK constraint restricting it to
-- unpaired | online | offline | expired. Every call therefore raised
-- `agents_status_check` and revoked nothing.
--
-- Caught by the pgTAP suite on the pull request, before the button existed in any
-- shipped build.
--
-- Widening the domain rather than reusing 'expired': that value means "a stale,
-- unclaimed pairing attempt", written by the pairing route when it retires an
-- abandoned code. An admin deliberately cutting off a working helper is a
-- different fact, and the camera hub now shows it differently — collapsing the
-- two would make an abandoned setup read as a revoked helper.

alter table public.agents
  drop constraint if exists agents_status_check;
alter table public.agents
  add constraint agents_status_check
  check (status = any (array['unpaired', 'online', 'offline', 'expired', 'revoked']));

comment on column public.agents.status is
  'unpaired | online | offline | expired | revoked. `expired` is an abandoned '
  'pairing attempt; `revoked` is an admin invalidating a working helper''s token.';
