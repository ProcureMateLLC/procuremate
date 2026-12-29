-- 0090: client-side idempotency key for inference result ingest.
--
-- The agent buffers results offline and re-delivers at-least-once (Slice 4).
-- apply_inference_result's idempotency is keyed on the result ROW id, which the
-- cloud generates per insert — so a re-delivered result would insert a NEW row
-- and the gate would apply inventory a SECOND time. Add an agent-supplied
-- idempotency key so the cloud dedupes the INSERT itself: a re-delivery hits the
-- unique index and is ignored, never creating a second row or re-running the gate.
--
-- Nullable + partial unique index: heartbeats and any pre-Slice-4 caller without
-- the key are unaffected (NULLs are not deduped). Idempotent migration.

alter table public.inference_results
  add column if not exists agent_request_id text;

create unique index if not exists inference_results_agent_request_id_key
  on public.inference_results (agent_request_id)
  where agent_request_id is not null;

notify pgrst, 'reload schema';
