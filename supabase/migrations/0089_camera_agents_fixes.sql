-- 0089: fixes for the camera agent pairing model (Stage B).
--
-- 1. agents.organization_id must be NULLABLE. An agent is created in the
--    UNPAIRED state (no org) at /api/agent/pair/start and only gets bound to an
--    org when a user claims it. 0088 created the column NOT NULL, which would
--    make every pair/start fail in production — the mocked route tests did not
--    catch it. Drop the NOT NULL.
--
-- 2. agents.token_hash should be UNIQUE. The Bearer-token auth looks an agent up
--    by token_hash; a unique constraint prevents a duplicate registration from
--    ever producing two paired rows with the same hash (which would break the
--    .maybeSingle() auth lookup). Cheap defense-in-depth flagged in review.
--
-- Idempotent: safe to re-apply (MCP now + db-migrations workflow on merge).

alter table public.agents alter column organization_id drop not null;

create unique index if not exists agents_token_hash_key on public.agents (token_hash);

notify pgrst, 'reload schema';
