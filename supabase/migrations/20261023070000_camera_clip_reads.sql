-- WS4-T5 (approved to open as a PR on 2026-10-18, DECISIONS.md WS4-D9 = a; it
-- applies only when the team merges): one numbers-only row per cloud clip read.
-- The recognize route writes it after answering the Helper, so a read's outcome,
-- finish reason, raw prompt/completion/thinking tokens, latency, movement counts
-- and image-quality numbers outlive the logs. No label text, product name, frame
-- or model-written string is stored: every text column is a fixed code.
-- Additive only: one new table, no backfill, no existing object changed. Nothing
-- reads or writes it until the matching web code deploys.
-- The hourly camera-health cron prunes rows older than 90 days.
-- Reversal: a forward anti-migration drops the table after the writer stops.
begin;
set local lock_timeout = '10s';

create table public.camera_clip_reads (
  id uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations(id) on delete cascade,
  camera_id uuid not null,
  occurred_at timestamptz not null default now(),
  captured_at timestamptz not null,
  contract text not null check (contract in ('none','room-catalog-v1','room-catalog-v2')),
  model text not null check (model ~ '^[a-z0-9][a-z0-9.-]{0,63}$'),
  reasoning_effort text not null check (reasoning_effort in ('none','minimal','low','medium','high')),
  max_tokens integer not null check (max_tokens between 1 and 1000000),
  outcome text not null check (outcome in ('read','unusable','malformed','unavailable','refused')),
  -- GeminiUnusableReason in apps/web/lib/gemini/client.ts, one for one.
  unusable_reason text check (unusable_reason in
    ('stopped_early','no_text','too_large','unreadable','body_cut_off','late')),
  finish_reason text check (finish_reason ~ '^[a-z_]{1,32}$'),
  attempts smallint check (attempts between 1 and 10),
  provider_ms integer check (provider_ms between 0 and 600000),
  frames smallint not null check (frames between 2 and 48),
  clip_span_ms integer not null check (clip_span_ms between 0 and 28800000),
  max_frame_gap_ms integer not null check (max_frame_gap_ms between 0 and 28800000),
  prompt_tokens integer check (prompt_tokens >= 0),
  completion_tokens integer check (completion_tokens >= 0),
  thinking_tokens integer check (thinking_tokens >= 0),
  movements smallint check (movements between 0 and 50),
  movements_with_product smallint check (movements_with_product between 0 and 50),
  movements_quantity_unchecked smallint check (movements_quantity_unchecked between 0 and 50),
  movements_salvaged smallint check (movements_salvaged between 0 and 50),
  choices_demoted smallint check (choices_demoted between 0 and 50),
  catalog_items smallint check (catalog_items between 0 and 100),
  catalog_truncated boolean,
  quality jsonb check (quality is null or (jsonb_typeof(quality) = 'object' and pg_column_size(quality) <= 1024)),
  constraint camera_clip_reads_camera_fkey foreign key (camera_id, organization_id)
    references public.cameras(id, organization_id) on delete cascade,
  constraint camera_clip_reads_unusable_reason check ((outcome = 'unusable') = (unusable_reason is not null))
);
create index camera_clip_reads_org_time on public.camera_clip_reads (organization_id, occurred_at desc);
create index camera_clip_reads_camera_capture on public.camera_clip_reads (camera_id, captured_at);
create index camera_clip_reads_occurred_at on public.camera_clip_reads (occurred_at);

-- Service role only: RLS on with no policies, nothing granted to members. Rows
-- are append-only: the recognize route inserts, the camera-health cron deletes.
alter table public.camera_clip_reads enable row level security;
revoke all on table public.camera_clip_reads from public, anon, authenticated, service_role;
grant select, insert, delete on table public.camera_clip_reads to service_role;

comment on table public.camera_clip_reads is
  'One numbers-only row per cloud clip read (WS4-T5). Service role only; fixed codes and counts, never label text or frames. Pruned after 90 days by /api/cron/camera-health.';

commit;
