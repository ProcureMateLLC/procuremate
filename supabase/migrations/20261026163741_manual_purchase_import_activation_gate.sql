begin;

-- P16's financial primitive has no retained-file/rights receipt input. Until
-- P14 supplies a guarded posting transaction, exposing it through PostgREST
-- bypasses the TypeScript file authorization and source-use checks. Preserve
-- the primitive for integration, but keep every application role denied.
revoke all on function public.import_purchase_record_v1(jsonb)
  from public, anon, authenticated, service_role;

commit;
