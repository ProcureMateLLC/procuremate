-- Forward correction: PostgreSQL regex repetition bound was rejected.
-- Preserve Gmail identifier bound256 with a separate length check.
begin;
set local lock_timeout='3s';
create or replace function public.gmail_accept_page_v1(p_connection uuid,p_token uuid,p_version bigint,p_expected jsonb,p_next jsonb,p_messages jsonb)
returns jsonb language plpgsql security definer set search_path='' as $$
declare c public.source_connections; m jsonb; v_revision text; v_id uuid; v_count integer:=0;
begin
  c:=public.source_assert_worker_v1(p_connection,p_token);
  if c.provider<>'gmail' or c.status<>'active' or c.checkpoint->>'version' is distinct from 'gmail-source-v1'
    or c.consent->>'version' is distinct from 'gmail-consent-v1' then
    raise exception 'forbidden: Native mailbox authorization required' using errcode='42501';
  end if;
  if c.checkpoint_version is distinct from p_version or (c.checkpoint->'sync') is distinct from coalesce(p_expected,'null'::jsonb) then
    raise exception 'conflict: Mailbox checkpoint changed' using errcode='23505';
  end if;
  if jsonb_typeof(p_next) is distinct from 'object' or p_next->>'version' is distinct from 'gmail-sync-v1'
    or p_next-array['version','scope','phase','start','end','historyId','page','seenPages','gaps']<>'{}'::jsonb
    or coalesce(p_next->>'phase' not in ('backfill','history','idle'),true)
    or coalesce(p_next->>'historyId' !~ '^[0-9]{1,40}$',true)
    or coalesce(p_next->>'scope' !~ '^[a-f0-9]{64}$',true)
    or coalesce(p_next->>'start' !~ '^[0-9]{1,16}$',true) or coalesce(p_next->>'end' !~ '^[0-9]{1,16}$',true)
    or (p_next->>'start')::numeric>(p_next->>'end')::numeric
    or jsonb_typeof(p_next->'gaps') is distinct from 'array' or jsonb_array_length(p_next->'gaps')>2
    or exists(select 1 from jsonb_array_elements_text(p_next->'gaps') g where g not in ('history_expired','window_limited'))
    or jsonb_typeof(p_next->'seenPages') is distinct from 'array' or jsonb_array_length(p_next->'seenPages')>10000
    or exists(select 1 from jsonb_array_elements_text(p_next->'seenPages') h where h!~'^[a-f0-9]{64}$')
    or (p_next->'page' is distinct from 'null'::jsonb and (jsonb_typeof(p_next->'page') is distinct from 'string' or length(p_next->>'page') not between 1 and 4096))
    or octet_length(p_next::text)>1048576
    or (c.checkpoint->'sync'<>'null'::jsonb and c.checkpoint#>>'{sync,scope}' is distinct from p_next->>'scope')
    or jsonb_typeof(p_messages) is distinct from 'array' or jsonb_array_length(p_messages)>10000 or octet_length(p_messages::text)>5242880
    or ((c.checkpoint->'sync')='null'::jsonb and jsonb_array_length(p_messages)<>0) then
    raise exception 'invalid: Native mailbox page required' using errcode='22023';
  end if;
  for m in select value from jsonb_array_elements(p_messages) loop
    if jsonb_typeof(m) is distinct from 'object' or m-array['id','change','revision','candidateSource']<>'{}'::jsonb
      or coalesce(m->>'id' !~ '^[A-Za-z0-9_-]+$',true) or coalesce(length(m->>'id') not between 1 and 256,true)
      or coalesce(m->>'change' not in ('inspect','deleted'),true)
      or coalesce(m->>'candidateSource' not in ('procurement_search','history'),true)
      or (m->'revision' is distinct from 'null'::jsonb and coalesce(m->>'revision' !~ '^[0-9]{1,40}$',true))
      or ((m->>'candidateSource'='procurement_search') is distinct from (m->'revision'='null'::jsonb)) then
      raise exception 'invalid: Native mailbox hint required' using errcode='22023';
    end if;
    v_revision:=coalesce(m->>'revision','search-v1')||':'||(m->>'change');
    v_id:=public.source_accept_object_v1(c.id,jsonb_build_object(
      'objectId',m->>'id','revision',v_revision,
      'deliveryId',encode(extensions.digest(convert_to((m->>'id')||':'||v_revision,'UTF8'),'sha256'),'hex'),
      'effectiveAt',null,'payload',jsonb_build_object('version','gmail-message-hint-v1','messageId',m->>'id',
        'change',m->>'change','candidateSource',m->>'candidateSource')));
    v_count:=v_count+1;
  end loop;
  update public.source_connections set checkpoint=jsonb_set(checkpoint,'{sync}',p_next),checkpoint_version=checkpoint_version+1,
    last_success_at=clock_timestamp(),last_error_code=null,updated_at=clock_timestamp() where id=c.id;
  return jsonb_build_object('checkpointVersion',c.checkpoint_version+1,'accepted',v_count);
end $$;
commit;
