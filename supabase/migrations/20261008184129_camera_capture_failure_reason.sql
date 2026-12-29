-- PM-573: carry a definitive capture login refusal to the shared camera status.
-- Nullable, with no default/backfill/index: existing Helpers remain compatible.
-- Reversal: remove application readers/writers before dropping this column in
-- a forward migration. Camera ownership, stock and history remain unchanged.
begin;
set local lock_timeout = '10s';

alter table public.cameras
  add column last_capture_failure_reason text
  constraint cameras_capture_failure_reason_check
  check (last_capture_failure_reason in ('login_rejected'));

comment on column public.cameras.last_capture_failure_reason is
  'Allowlisted reason for last_capture_failure_at. NULL is an unspecified capture failure. Only meaningful while that failure is not superseded by decoded-frame proof or the monitoring resume boundary.';

commit;
