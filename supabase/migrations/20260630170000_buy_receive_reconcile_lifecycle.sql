-- =============================================================================
-- 20260630170000_buy_receive_reconcile_lifecycle  (PM-267 / PM-266)
--
-- Closes the operational loop on the existing `recommendations` table — no new
-- table. A recommendation now carries a buy -> receive -> reconcile lifecycle:
--   active -> accepted(=approved) -> awaiting_receipt -> received | reconciled
-- (plus the existing dismissed / snoozed / expired / cancelled_* terminals).
--
-- All mutations stay behind `security definer` RPCs: `recommendations` denies
-- direct authenticated writes (0028 RLS + 0031 revoke), so the route layer only
-- ever calls these functions. Lifecycle transitions are owner/manager-only via a
-- new `recommendation.lifecycle` capability (mirrors 0054's research gate); staff
-- keep read access through the unchanged org-scoped select policy.
--
-- Receiving variance is recorded in the existing `discrepancies` table as
-- type='count_mismatch' (today only read by the shrinkage report), reusing
-- expected_value / observed_value — no new discrepancy type.
-- =============================================================================

-- ---------------------------------------------------------------------------
-- Reconcile status (fresh enum — values usable immediately within this txn,
-- unlike ALTER TYPE ... ADD VALUE below).
-- ---------------------------------------------------------------------------
do $$ begin
  create type reconcile_status_t as enum ('pending', 'match', 'short', 'over');
exception when duplicate_object then null; end $$;

-- ---------------------------------------------------------------------------
-- New lifecycle states on recommendation_status_t.
-- NOTE: a value added via ADD VALUE cannot be *used* in the same transaction,
-- so these literals appear only inside plpgsql function bodies (deferred to call
-- time) and never in a column default, CHECK, or partial-index predicate here.
-- ---------------------------------------------------------------------------
alter type recommendation_status_t add value if not exists 'purchased';
alter type recommendation_status_t add value if not exists 'awaiting_receipt';
alter type recommendation_status_t add value if not exists 'received';
alter type recommendation_status_t add value if not exists 'reconciled';

-- ---------------------------------------------------------------------------
-- Lifecycle columns. `approved_by` / `received_by` FK users like
-- reorder_threshold_proposals.decided_by; `invoice_id` links the receipt.
-- ---------------------------------------------------------------------------
alter table recommendations
  add column if not exists approved_by      uuid references users(id) on delete set null,
  add column if not exists approved_at      timestamptz,
  add column if not exists purchased_at     timestamptz,
  add column if not exists expected_qty     integer,
  add column if not exists received_qty     integer,
  add column if not exists received_at      timestamptz,
  add column if not exists received_by      uuid references users(id) on delete set null,
  add column if not exists invoice_id       uuid references invoices(id) on delete set null,
  add column if not exists reconcile_status reconcile_status_t not null default 'pending';

-- Indexes: invoice back-reference, and the org+status scan the receiving route
-- runs to find awaiting-receipt recs. (No partial index on the new enum value —
-- that would be an unsafe same-txn use of 'awaiting_receipt'.)
create index if not exists recommendations_invoice_idx on recommendations (invoice_id);
create index if not exists recommendations_org_status_idx on recommendations (organization_id, status);

-- ---------------------------------------------------------------------------
-- Capability: lifecycle transitions are owner/manager only (staff read-only),
-- unlike the permissive `recommendation.act` seed (0029) granted to every role.
-- ---------------------------------------------------------------------------
insert into role_capabilities (role, capability) values
  ('owner',   'recommendation.lifecycle'),
  ('manager', 'recommendation.lifecycle')
on conflict (role, capability) do nothing;

-- ---------------------------------------------------------------------------
-- Lifecycle action RPCs (mirror accept/dismiss in 0031). Each is org-scoped via
-- current_organization_id(), gated by recommendation.lifecycle, and guards its
-- legal source state — an illegal transition raises 'forbidden: ...', which the
-- route maps to 403 (same as the existing recommendation actions).
-- ---------------------------------------------------------------------------

-- approve: active -> accepted (records who approved + when).
create or replace function rec_lifecycle_approve(p_rec uuid)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if not role_has_capability(auth.uid(), 'recommendation.lifecycle') then
    raise exception 'forbidden: capability';
  end if;
  update recommendations
     set status = 'accepted', approved_by = auth.uid(), approved_at = now(),
         accepted_at = now(), updated_at = now()
   where id = p_rec and organization_id = v_org and status = 'active';
  if not found then raise exception 'forbidden: rec not active or not in org'; end if;
end $$;
grant execute on function rec_lifecycle_approve(uuid) to authenticated;

-- mark purchased: accepted -> awaiting_receipt (records purchase time + the
-- expected quantity the order was placed for). p_expected_qty is optional so an
-- expectation already seeded on the rec is preserved when omitted.
create or replace function rec_lifecycle_mark_purchased(p_rec uuid, p_expected_qty integer default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if not role_has_capability(auth.uid(), 'recommendation.lifecycle') then
    raise exception 'forbidden: capability';
  end if;
  update recommendations
     set status = 'awaiting_receipt', purchased_at = now(),
         expected_qty = coalesce(p_expected_qty, expected_qty), updated_at = now()
   where id = p_rec and organization_id = v_org and status = 'accepted';
  if not found then raise exception 'forbidden: rec not accepted or not in org'; end if;
end $$;
grant execute on function rec_lifecycle_mark_purchased(uuid, integer) to authenticated;

-- cancel / deny: any pre-receipt state -> dismissed (reason kept for the record).
create or replace function rec_lifecycle_cancel(p_rec uuid, p_reason text default null)
returns void language plpgsql security definer set search_path = public as $$
declare v_org uuid := current_organization_id();
begin
  if not role_has_capability(auth.uid(), 'recommendation.lifecycle') then
    raise exception 'forbidden: capability';
  end if;
  update recommendations
     set status = 'dismissed', dismissed_at = now(),
         cancelled_reason = p_reason, updated_at = now()
   where id = p_rec and organization_id = v_org
     and status in ('active', 'accepted', 'awaiting_receipt');
  if not found then raise exception 'forbidden: rec not cancellable or not in org'; end if;
end $$;
grant execute on function rec_lifecycle_cancel(uuid, text) to authenticated;

-- receive: awaiting_receipt -> received | reconciled. Called from the invoice
-- approve route after a line is matched to a rec and the (pure) reconcile
-- decision is computed. p_reconcile_status drives both the rec terminal state
-- ('match' -> reconciled, else received) and whether a variance discrepancy is
-- written — keeping one source of truth for the decision. received_by is the
-- session user who signed for the delivery.
create or replace function rec_receive(
  p_rec uuid,
  p_received_qty integer,
  p_invoice uuid,
  p_reconcile_status reconcile_status_t,
  p_expected_qty integer
)
returns void language plpgsql security definer set search_path = public as $$
declare
  v_org   uuid := current_organization_id();
  v_item  uuid;
begin
  if not role_has_capability(auth.uid(), 'recommendation.lifecycle') then
    raise exception 'forbidden: capability';
  end if;
  update recommendations
     set status = (case when p_reconcile_status = 'match' then 'reconciled' else 'received' end)::recommendation_status_t,
         received_qty = p_received_qty, received_at = now(), received_by = auth.uid(),
         invoice_id = p_invoice, reconcile_status = p_reconcile_status, updated_at = now()
   where id = p_rec and organization_id = v_org and status = 'awaiting_receipt'
   returning inventory_item_id into v_item;
  if not found then raise exception 'forbidden: rec not awaiting receipt or not in org'; end if;

  -- Any non-match is a receiving variance -> a count_mismatch discrepancy
  -- (the same table/shape the shrinkage report already reads).
  if p_reconcile_status <> 'match' then
    insert into discrepancies (organization_id, inventory_item_id, type, expected_value, observed_value, status, notes)
    values (v_org, v_item, 'count_mismatch', p_expected_qty, p_received_qty, 'open', 'Receiving variance');
  end if;
end $$;
grant execute on function rec_receive(uuid, integer, uuid, reconcile_status_t, integer) to authenticated;

-- The default function grant includes PUBLIC (and thus anon). The capability gate
-- already rejects anon (auth.uid() is null), but revoke EXECUTE from anon/public
-- for defense-in-depth and to match the existing recommendation action RPCs
-- (accept/dismiss are authenticated-only).
revoke execute on function rec_lifecycle_approve(uuid) from anon, public;
revoke execute on function rec_lifecycle_mark_purchased(uuid, integer) from anon, public;
revoke execute on function rec_lifecycle_cancel(uuid, text) from anon, public;
revoke execute on function rec_receive(uuid, integer, uuid, reconcile_status_t, integer) from anon, public;
