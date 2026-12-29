-- Self-service canonical display name; no role, tenant, or user-id argument.
create or replace function public.update_own_display_name(p_name text)
returns text language plpgsql security definer set search_path = '' as $$
declare
  v_name text := btrim(p_name);
  v_saved text;
begin
  if auth.uid() is null then raise exception 'unauthorized'; end if;
  if v_name is null or length(v_name)=0 or length(v_name)>120 then
    raise exception 'invalid: name must contain 1 to 120 characters';
  end if;
  update public.users set name=v_name
    where id=auth.uid() and organization_id=public.current_organization_id()
      and removed_at is null
    returning name into v_saved;
  if not found then raise exception 'forbidden: active workspace membership required'; end if;
  return v_saved;
end $$;
revoke all on function public.update_own_display_name(text) from public, anon;
grant execute on function public.update_own_display_name(text) to authenticated;
notify pgrst, 'reload schema';
