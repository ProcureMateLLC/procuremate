-- PM-475: before/after evidence stays on the facility machine (PM-448 forbids
-- image egress; PM-477 gates any exception). The cloud row records only HOW
-- MANY pairs the helper stored locally for the event, so review surfaces can
-- offer the helper's local /evidence page — and old rows (0) look normal, not
-- broken.
alter table public.inference_results
  add column if not exists local_evidence_pairs integer not null default 0
  check (local_evidence_pairs between 0 and 4);

comment on column public.inference_results.local_evidence_pairs is
  'How many before/after evidence pairs the producing helper stored on the facility machine for this event (PM-475). A count only: the images themselves never leave the building (PM-448) and are served by the helper''s local /evidence page, retention-capped on that machine.';
