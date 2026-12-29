-- Defense-in-depth: enforce one ACTIVE public.users row per email.
--
-- Today the "one account per person" guarantee rests entirely on GoTrue
-- de-duplicating auth.users upstream (rows here are keyed by auth.users.id, and
-- Supabase links email/password + Google identities onto a single auth user).
-- public.users.email itself has no uniqueness, so if the upstream auth config
-- ever changed (e.g. legacy "allow same email across providers" flipped on),
-- nothing at this layer would stop a second row for the same person.
--
-- This partial unique index closes that gap. It is:
--   * case-insensitive (lower(email)) — Ada@x.com and ada@x.com collide, and
--   * scoped to active rows (removed_at is null) so a soft-deleted member never
--     blocks a legitimate re-add of the same email (see 0045 soft-delete).
--
-- Safe to build: production currently has zero duplicate emails in public.users.
-- Adds no column, so packages/shared-types/database.types.ts is unaffected
-- (indexes are not reflected in generated types).
create unique index if not exists users_email_active_unique
  on public.users (lower(email))
  where removed_at is null;
