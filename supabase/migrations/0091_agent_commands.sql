-- 0091: outbound command channel for the on-site agent (Slice 4 part 2b).
--
-- The agent is outbound-only (it cannot be reached inbound). To tell it to
-- "connect this camera" (carrying the E2E-encrypted camera credentials), the
-- cloud ENQUEUES a command the agent polls for. The credential ciphertext is
-- sealed to the agent's public key (libsodium sealed box) — the cloud stores
-- and relays it but CANNOT read it.
--
-- Idempotent + additive.

create table if not exists public.agent_commands (
  id uuid primary key default gen_random_uuid(),
  agent_id uuid not null references public.agents(id) on delete cascade,
  organization_id uuid not null references public.organizations(id) on delete cascade,
  camera_id uuid references public.cameras(id) on delete cascade,
  type text not null,                         -- connect | start_inference | stop_inference
  payload jsonb not null default '{}'::jsonb, -- e.g. {encrypted_credentials:"<b64 ciphertext>"} — opaque to the cloud
  status text not null default 'pending',     -- pending | delivered | done | failed
  result jsonb,
  created_at timestamptz not null default now(),
  delivered_at timestamptz,
  completed_at timestamptz
);

create index if not exists agent_commands_agent_status_idx
  on public.agent_commands (agent_id, status, created_at);

alter table public.agent_commands enable row level security;

-- UI may read command status for its own org; inserts/updates happen through the
-- service-role path (the connect endpoint enqueues; the agent updates via token).
drop policy if exists agent_commands_select on public.agent_commands;
create policy agent_commands_select on public.agent_commands for select to authenticated
  using (organization_id = current_organization_id());

notify pgrst, 'reload schema';
