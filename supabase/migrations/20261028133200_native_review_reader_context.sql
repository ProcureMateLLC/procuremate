-- PM-680: qualify the private reader context separately from the persisted result column.
begin;
create or replace function public.load_invoice_capture_v2(p_id uuid default null,p_after uuid default null,p_query text default '',p_products uuid[] default '{}') returns jsonb
language plpgsql security definer set search_path='' as $$
declare v_response jsonb; r public.invoice_capture_reviews;
begin
 v_response:=public.load_invoice_capture_v1(p_id,p_after,p_query,p_products);
 if p_id is null then return v_response; end if;
 select * into r from public.invoice_capture_reviews where id=p_id and organization_id=public.current_organization_id()
  and revision=(v_response#>>'{draft,revision}')::integer;
 if not found then raise exception 'conflict: Review changed; reload before saving' using errcode='23505'; end if;
 return jsonb_set(v_response,'{draft}',public.invoice_capture_json_v2(r));
end $$;
notify pgrst, 'reload schema';
commit;
