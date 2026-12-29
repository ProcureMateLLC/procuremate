-- Account erasure must not erase durable stock-write keys or their receipts.
-- Clear only attribution when a separately authorized Auth deletion happens.
-- This migration neither deletes accounts nor starts a deletion process.
--
-- Reversal: restore the original FK action and NOT NULL only while attribution
-- remains populated. Once an account was erased, its identity must not be
-- reconstructed merely to reverse the nullable-column change.
begin;
set local lock_timeout = '5s';
set local statement_timeout = '30s';

alter table public.scan_commits
  alter column committed_by drop not null,
  drop constraint scan_commits_committed_by_fkey,
  add constraint scan_commits_committed_by_fkey
    foreign key (committed_by) references auth.users(id) on delete set null;

alter table public.mobile_write_commits
  alter column committed_by drop not null,
  drop constraint mobile_write_commits_committed_by_fkey,
  add constraint mobile_write_commits_committed_by_fkey
    foreign key (committed_by) references auth.users(id) on delete set null;

comment on column public.scan_commits.committed_by is
  'Original account attribution; null after account erasure. The replay key and receipt remain authoritative.';
comment on column public.mobile_write_commits.committed_by is
  'Original claimant; null after account erasure. Never delete or reassign the claim to make a retry succeed.';
commit;
