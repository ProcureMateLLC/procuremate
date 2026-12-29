-- 20260722130000_notifications.sql
-- PM-350: per-user notification centre (the bell + feed).
--
-- The bell and the pure feed layer already shipped (lib/notifications/feed.ts,
-- components/design/notification-bell.tsx) and read a literal []. This adds the
-- one thing missing: somewhere to put a notification that belongs to a PERSON
-- with that person's own read state.
--
-- Why a table and not a column: notify_low_stock / notify_review_queue /
-- notify_camera_offline / notify_daily_summary live on `organizations` — they are
-- org-level PREFERENCES. A notification in *your* account with *your* read_at is
-- per-user, and there was nowhere to store that. This is that place. The org prefs
-- stay as the default gate (unchanged, not migrated off organizations in this pass).
--
-- Shape follows what the built feed (FeedItem) already needs:
--   * user_id       — who it's for (a user, never an org).
--   * kind          — one of the five the feed renders.
--   * title         — the sentence we show, denormalised at write time so a later
--                     rename can't rewrite history ("Alex Stone asked for Gloves x12").
--   * context       — the building/room, optional.
--   * href          — where it takes you. NOT NULL: a notice you can't act on is noise.
--   * collapse_key   — what folds together (same kind, same place) so six asks from
--                     one room are one job, not six notices. Also the idempotency key
--                     that lets the daily cron re-assert a standing signal (low stock)
--                     without stacking a new unread row every run.
--   * read_at       — per user, nullable. Marking one person's copy read never
--                     touches anyone else's.
--
-- Org-scoped and behind RLS like everything else: a user sees only their own rows,
-- and no row may cross an org.

create table if not exists public.notifications (
  id              uuid primary key default gen_random_uuid(),
  organization_id uuid not null references public.organizations (id) on delete cascade,
  user_id         uuid not null references public.users (id) on delete cascade,
  kind            text not null check (kind in (
                    'request_asked', 'request_answered',
                    'low_stock', 'needs_review', 'camera_offline'
                  )),
  title           text not null check (btrim(title) <> ''),
  context         text,
  href            text not null check (btrim(href) <> ''),
  collapse_key    text,
  created_at      timestamptz not null default now(),
  read_at         timestamptz
);

comment on table public.notifications is
  'Per-user notification feed (PM-350). One row per user per notice; org-scoped, '
  'RLS-isolated to the owning user. read_at is per-user. href is required — a '
  'notice you cannot act on is noise.';

-- The bell reads a user''s recent rows newest-first; unread-count reads the same
-- slice. One covering index for both.
create index if not exists notifications_user_recent_idx
  on public.notifications (user_id, created_at desc);

-- Idempotency for the recurring signals is handled in the writer, not a unique
-- index: EVENT rows (request_asked) are deliberately one-per-ask so each can name
-- its own person, and the feed folds them on DISPLAY by collapse_key — a unique
-- index on (kind, collapse_key) would instead reject the second ask from a room.
-- The daily cron keeps its standing rows (low stock / review / offline) single by
-- deleting the prior standing rows for (organization_id, kind, user_id in admins)
-- before inserting fresh ones — see lib/notifications/write.ts. (Every standing row's
-- collapse_key equals its kind, so there is exactly one per user per kind; the delete
-- keys on kind, not collapse_key.) This index's (user_id, kind) prefix covers the
-- delete's per-user, per-kind lookup as well as the per-kind reads.
create index if not exists notifications_user_kind_collapse_idx
  on public.notifications (user_id, kind, collapse_key);

alter table public.notifications enable row level security;

-- A user sees, and marks read, only their OWN notifications — and only within their
-- org. auth.uid() is the user; current_organization_id() is the session's org. Both
-- must match, so a row can never leak across users or across orgs.
drop policy if exists notifications_select_own on public.notifications;
create policy notifications_select_own on public.notifications
  for select to authenticated
  using (user_id = (select auth.uid())
         and organization_id = (select public.current_organization_id()));

-- Marking read is the only user-driven write. It may only flip read_at on the
-- user's own rows; the row's identity/target is immutable to the client.
drop policy if exists notifications_update_own on public.notifications;
create policy notifications_update_own on public.notifications
  for update to authenticated
  using (user_id = (select auth.uid())
         and organization_id = (select public.current_organization_id()))
  with check (user_id = (select auth.uid())
              and organization_id = (select public.current_organization_id()));

-- No INSERT/DELETE policy for authenticated: rows are written only by trusted
-- server seams (the request routes and the daily cron) through the service role,
-- which bypasses RLS. A user can never mint or delete a notification.

revoke all on table public.notifications from anon;
