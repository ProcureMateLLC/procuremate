-- PM-673: an upstream count may already include a physical delivery. The legacy
-- receiving request supplies no count linkage, so it cannot safely add a delta.
-- Keep the delivery awaiting receipt until that reconciliation is explicit.
begin;
create or replace function stock_authority.receive_change(p_item uuid,p_delta integer,p_proof jsonb) returns uuid
language plpgsql security definer set search_path='' as $$
declare v_change uuid;
begin
 perform id from public.inventory_items where id=p_item for update;
 if exists(select 1 from public.stock_authorities where inventory_item_id=p_item
   and anchor_at is not null and mode='upstream_count_reconciled') then
  raise exception 'conflict: Upstream counts own this stock pool; reconcile receiving with the source count' using errcode='23505';
 end if;
 insert into stock_authority.write_permits values(txid_current(),p_item,p_delta);
 v_change:=public.apply_inventory_change_v2(p_item,p_delta,'vendor_delivery',p_proof);
 delete from stock_authority.write_permits where transaction_id=txid_current() and item_id=p_item;
 update public.inventory_changes set source_effective_at=clock_timestamp(),consumption_eligible=false where id=v_change;
 return v_change;
end $$;
commit;
