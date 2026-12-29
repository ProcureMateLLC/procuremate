-- Drop the agent_commands outbound channel: it never had a producer.
--
-- 0091 created the table for an E2E sealed-box credential relay — the cloud
-- would enqueue a "connect" command carrying camera credentials sealed to the
-- agent's Curve25519 public key, and the agent would poll for it. The agent
-- side was fully built and tested. The cloud side never was: 0091's own comment
-- says "inserts/updates happen through the service-role path (the connect
-- endpoint enqueues)", and that endpoint was never written.
--
-- Verified before dropping: no INSERT into agent_commands exists anywhere in
-- the repo. The only references were /api/agent/commands (SELECT + mark
-- delivered) and /api/agent/commands/[id]/result (SELECT + mark terminal) —
-- i.e. the consumer half reading a queue nothing ever wrote to. The agent
-- therefore spent a rate-limited round-trip every 60s to receive [].
--
-- The shipped connect path is the localhost bridge: the browser posts the
-- camera login to 127.0.0.1:47615, the agent validates it against the camera
-- and writes it straight to the OS keychain. Credentials never traverse the
-- cloud at all, so the relay is not merely unused — it is redundant with a
-- design that leaks less.
--
-- This drops only the table. `agents.public_key` is deliberately RETAINED even
-- though the current pairing handshake no longer writes or reads it: removing a
-- column is a separate destructive cleanup that requires its own production
-- evidence and approval.
--
-- Schema recovery: re-run 0091 to recreate an empty table. Row data would
-- require a backup, so fail closed if production contains even one row rather
-- than asserting from repository evidence that the live table is empty.

do $$
declare
  v_has_rows boolean := false;
begin
  if to_regclass('public.agent_commands') is not null then
    -- Held until the migration transaction commits, closing the gap between
    -- the empty check and DROP so a concurrent producer cannot lose a row.
    execute 'lock table public.agent_commands in access exclusive mode';
    execute 'select exists (select 1 from public.agent_commands)'
      into v_has_rows;
    if v_has_rows then
      raise exception
        'preflight: agent_commands contains rows; preserve or investigate them before dropping';
    end if;
    -- Keep lock, check, and destruction in the same statement even under
    -- psql's default autocommit mode.
    execute 'drop table public.agent_commands';
  end if;
end;
$$;

notify pgrst, 'reload schema';
