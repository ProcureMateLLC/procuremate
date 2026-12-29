-- PM-682: a stale policy is a permanent conflict, not a retryable serialization failure.
-- PostgREST 14 retries 40001 indefinitely; PT409 preserves the intended conflict response.
-- Replace only these two error codes. Signature, locks, checks, audit and grants are unchanged.
begin;

create or replace function public.mutate_automatic_policy_v1(p_expected_revision integer,p_command jsonb)
returns public.automatic_order_policies language plpgsql security definer set search_path='' as $$
declare v_user public.users; v_policy public.automatic_order_policies; v_before jsonb; v_config jsonb;
 v_bindings jsonb; v_action text:=p_command->>'action'; v_mode text; v_org uuid;
begin
 select u.* into v_user from public.users u join public.organizations o on o.id=u.organization_id
  where u.id=auth.uid() and u.removed_at is null and o.deleted_at is null and u.role in ('owner','manager') for share of u,o;
 if v_user.id is null then raise exception using errcode='42501',message='Only active owners and managers can change automatic policies'; end if;
 v_org:=v_user.organization_id;
 if p_expected_revision is null or p_expected_revision<0 or p_command is null or jsonb_typeof(p_command)<>'object'
  or octet_length(p_command::text)>70000 then raise exception using errcode='22023',message='Invalid policy command'; end if;
 perform pg_catalog.pg_advisory_xact_lock(pg_catalog.hashtextextended(v_org::text,682));
 select * into v_policy from public.automatic_order_policies where organization_id=v_org for update;
 if coalesce(v_policy.revision,0)<>p_expected_revision then raise exception using errcode='PT409',message='Policy changed; reload before continuing'; end if;
 v_before:=to_jsonb(v_policy);
 if v_action='save' then
  if p_command-array['action','config']<>'{}'::jsonb or not public.automatic_policy_config_valid_v1(p_command->'config') then
   raise exception using errcode='22023',message='Invalid bounded policy'; end if;
  v_config:=p_command->'config';v_bindings:=public.automatic_policy_bindings_v1(v_org,v_config);v_mode:='off';
 elsif v_action='enable' then
  if v_policy.organization_id is null or p_command-array['action','mode','consent']<>'{}'::jsonb
   or p_command->'consent' is distinct from 'true'::jsonb or p_command->>'mode' is null or p_command->>'mode' not in ('recommend','automatic') then
   raise exception using errcode='22023',message='Explicit policy consent required'; end if;
  v_config:=v_policy.config;v_bindings:=public.automatic_policy_bindings_v1(v_org,v_config);
  if v_bindings<>v_policy.bindings then raise exception using errcode='PT409',message='Policy resources changed; edit and review again'; end if;
  v_mode:=p_command->>'mode';
 elsif v_action='pause' then
  if v_policy.organization_id is null or p_command-array['action']<>'{}'::jsonb then raise exception using errcode='22023',message='Invalid pause'; end if;
  v_config:=v_policy.config;v_bindings:=v_policy.bindings;v_mode:='off';
 else raise exception using errcode='22023',message='Invalid policy action'; end if;
 insert into public.automatic_order_policies(organization_id,revision,mode,config,bindings,updated_by,updated_at,authorized_by,authorized_at)
 values(v_org,p_expected_revision+1,v_mode,v_config,v_bindings,v_user.id,clock_timestamp(),
   case when v_action='enable' then v_user.id end,case when v_action='enable' then clock_timestamp() end)
 on conflict(organization_id) do update set revision=excluded.revision,mode=excluded.mode,config=excluded.config,bindings=excluded.bindings,
  updated_by=excluded.updated_by,updated_at=excluded.updated_at,authorized_by=excluded.authorized_by,authorized_at=excluded.authorized_at
 returning * into v_policy;
 insert into public.audit_log(organization_id,actor_user_id,actor_email,actor_role,action,target_type,target_id,source,metadata)
 values(v_org,v_user.id,v_user.email,v_user.role,'update','automatic_order_policy',v_org::text,'manual',
  jsonb_build_object('contract','automatic-policy-v1','operation',v_action,'before',v_before,'after',to_jsonb(v_policy)));
 return v_policy;
end $$;

commit;
