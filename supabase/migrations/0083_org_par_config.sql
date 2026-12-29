-- =============================================================================
-- Location System v2 — Stage 9: org par config (operation type + daily volume).
-- (docs/specs/location-system-v2.md — "Stage 9 wiring" outstanding item.)
--
-- The universal par engine needs two operator inputs: an operation type (the unit
-- the business counts in — residents, patients/day…) and a typical daily volume.
-- Onboarding collects them; Mate supplies the per-type coefficient from a code
-- library (apps/web/lib/par/coefficients.ts). These columns persist the inputs so
-- pars can be (re)computed, and self-tuning has the benchmark context it converges
-- from.
-- =============================================================================

alter table organizations add column if not exists operation_unit text;
alter table organizations add column if not exists daily_volume numeric;

-- set_org_par_config — owner/admin sets the org's operation type + daily volume.
-- Tenant-scoped (current org only); staff are blocked.
create or replace function set_org_par_config(p_operation_unit text, p_daily_volume numeric)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_org  uuid := current_organization_id();
  v_role user_role_t;
begin
  if v_org is null then raise exception 'forbidden: no organization context'; end if;
  select role into v_role from users where id = auth.uid() and removed_at is null;
  if v_role is null or v_role = 'staff' then
    raise exception 'forbidden: only an admin can set par configuration';
  end if;
  update organizations
     set operation_unit = nullif(btrim(coalesce(p_operation_unit, '')), ''),
         daily_volume   = case
                            when p_daily_volume is null or p_daily_volume < 0 then null
                            else p_daily_volume
                          end
   where id = v_org;
end $$;

revoke all on function set_org_par_config(text, numeric) from public, anon;
grant execute on function set_org_par_config(text, numeric) to authenticated;
