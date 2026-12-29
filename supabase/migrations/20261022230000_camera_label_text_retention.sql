-- WS6-T10 / WS6-D3: reviewed label transcripts expire after 90 days by default.
-- Pending review evidence is never redacted. Reconnect receipts must not retain
-- credentials embedded in stream paths. This helper mirrors the Helper/web rule.
begin;
set local lock_timeout = '10s';

create or replace function camera_attribution.rtsp_path_has_credentials(p_path text)
returns boolean
language plpgsql immutable
set search_path = ''
as $$
declare
  v_query text;
  v_part text;
  v_name text;
begin
  if p_path is null then return false; end if;
  if split_part(p_path, '?', 1) ~* '(user(name)?|usr|login|account|pass(word|wd)?|pwd|auth|token|secret)=' then
    return true;
  end if;
  if strpos(p_path, '?') = 0 then return false; end if;
  v_query := substr(p_path, strpos(p_path, '?') + 1);
  foreach v_part in array string_to_array(v_query, '&') loop
    v_name := lower(split_part(v_part, '=', 1));
    if strpos(v_name, '%') > 0 or v_name ~ 'auth|token|key|pass|pwd|secret|signature|user|usr|login|account|cred' then
      return true;
    end if;
  end loop;
  return false;
end $$;
revoke all on function camera_attribution.rtsp_path_has_credentials(text)
  from public, anon, authenticated, service_role;

-- The authenticated reconnect RPC must enforce the same rule even when callers
-- bypass the web validator. Preserve the latest main body and its existing guards.
create or replace function public.reassociate_saved_camera(
  p_request_id uuid, p_saved_camera_id uuid, p_candidate_camera_id uuid,
  p_agent_id uuid, p_expected_saved jsonb, p_expected_candidate jsonb, p_local_connection jsonb
) returns jsonb language plpgsql security definer set search_path = '' as $$
declare
  v_org uuid := public.current_organization_id();
  v_saved public.cameras;
  v_candidate public.cameras;
  v_previous public.camera_reassociations;
  v_receipt jsonb;
  v_info jsonb;
begin
  if auth.uid() is null or v_org is null or public.is_owner_or_manager() is not true then
    raise exception 'forbidden: admin access required to reconnect cameras';
  end if;
  if p_request_id is null or p_saved_camera_id is null or p_candidate_camera_id is null
     or p_saved_camera_id = p_candidate_camera_id or p_agent_id is null then
    raise exception 'invalid: two different cameras and a reconnect request are required';
  end if;
  -- Same camera -> helper ordering as the activation/replacement transactions.
  perform 1 from public.cameras where organization_id = v_org
    and id in (p_saved_camera_id, p_candidate_camera_id) order by id for update;
  select * into v_saved from public.cameras where id=p_saved_camera_id and organization_id=v_org;
  if not found then raise exception 'not found: saved camera'; end if;
  select * into v_candidate from public.cameras where id=p_candidate_camera_id and organization_id=v_org;
  if not found then raise exception 'not found: discovered camera'; end if;
  perform 1 from public.agents where id=p_agent_id and organization_id=v_org
    and token_hash is not null and status in ('online','offline') for update;
  if not found or v_saved.agent_ref is distinct from p_agent_id
     or v_candidate.agent_ref is distinct from p_agent_id then
    raise exception 'conflict: both cameras must belong to this linked Desktop';
  end if;

  select * into v_previous from public.camera_reassociations
    where request_id=p_request_id or candidate_camera_id=p_candidate_camera_id;
  if found then
    if v_previous.organization_id=v_org and v_previous.request_id=p_request_id
       and v_previous.saved_camera_id=p_saved_camera_id and v_previous.agent_id=p_agent_id
       and v_previous.candidate_camera_id=p_candidate_camera_id
       and v_previous.expected_saved=p_expected_saved
       and v_previous.expected_candidate=p_expected_candidate
       and v_previous.receipt->'local_connection'=p_local_connection
       and public.camera_reconnect_snapshot(v_saved)=v_previous.receipt->'saved_snapshot' then
      return v_previous.receipt;
    end if;
    raise exception 'conflict: reconnect already completed or camera changed; refresh camera setup';
  end if;
  if p_expected_saved is distinct from public.camera_reconnect_snapshot(v_saved)
     or p_expected_candidate is distinct from public.camera_reconnect_snapshot(v_candidate) then
    raise exception 'conflict: camera details changed; refresh camera setup';
  end if;
  if v_saved.connection_type <> 'rtsp' or v_candidate.connection_type <> 'rtsp'
     or v_saved.ip_address is null or v_candidate.ip_address is null
     or v_saved.ip_address = v_candidate.ip_address
     or v_saved.device_info->>'removed_at' is not null
     or v_saved.device_info->>'reassociated_to' is not null
     or v_saved.mac_address is not null
     or nullif(v_saved.device_info->>'onvif_epr','') is not null
     or nullif(v_saved.device_info->>'cloud_provider','') is not null
     or nullif(v_saved.device_info->>'cloud_device_id','') is not null
     or coalesce(v_saved.device_info->>'agent_identity','ip:' || v_saved.ip_address)
          <> 'ip:' || v_saved.ip_address then
    raise exception 'conflict: saved camera must have only its previous IP identity';
  end if;
  if v_candidate.status <> 'discovered' or v_candidate.room_id is not null
     or v_candidate.frame_egress_acknowledged_at is not null
     or v_candidate.frame_egress_acknowledged_by is not null
     or v_candidate.device_info->>'removed_at' is not null
     or v_candidate.device_info->>'setup_dismissed_at' is not null
     or v_candidate.device_info->>'reassociated_to' is not null
     or exists(select 1 from public.zones where camera_id=p_candidate_camera_id)
     or exists(select 1 from public.camera_events where camera_id=p_candidate_camera_id)
     or exists(select 1 from public.inference_results where camera_id=p_candidate_camera_id)
     or exists(select 1 from public.hosted_inference_requests where camera_id=p_candidate_camera_id)
     or exists(select 1 from public.camera_stock_reviews where camera_id=p_candidate_camera_id)
     or exists(select 1 from camera_attribution.areas where counting_camera_id=p_candidate_camera_id) then
    raise exception 'conflict: choose an unused discovered camera';
  end if;
  -- Only a secret-free, preview-verified stream target crosses this boundary.
  -- The helper derives its ONVIF URL from the trusted discovery snapshot.
  if p_local_connection is null or jsonb_typeof(p_local_connection) <> 'object'
     or (p_local_connection - array['identity_key','ip','mac','onvif_epr','rtsp_port','rtsp_scheme','rtsp_path']) <> '{}'::jsonb
     or p_local_connection->>'ip' is distinct from v_candidate.ip_address
     or p_local_connection->>'mac' is distinct from v_candidate.mac_address
     or p_local_connection->>'onvif_epr' is distinct from v_candidate.device_info->>'onvif_epr'
     or p_local_connection->>'identity_key' is distinct from coalesce(v_candidate.device_info->>'agent_identity','ip:' || v_candidate.ip_address)
     or coalesce(v_candidate.rtsp_url,'') ~* '^[a-z]+://[^/]*@'
     or coalesce(v_candidate.onvif_service_url,'') ~* '^[a-z]+://[^/]*@'
     or coalesce(p_local_connection->>'rtsp_scheme','rtsp') not in ('rtsp','rtsps')
     or (p_local_connection->>'rtsp_port' is not null and
       (p_local_connection->>'rtsp_port' !~ '^[0-9]{1,5}$' or
        (p_local_connection->>'rtsp_port')::int not between 1 and 65535))
     or (p_local_connection->>'rtsp_path' is not null and
       (length(p_local_connection->>'rtsp_path') > 2048 or
        p_local_connection->>'rtsp_path' !~ '^/[^@#]*$' or
        -- Keep main's broader name check beside the shared Helper rule, so the
        -- cloud refuses any path either one flags (it fails closed).
        p_local_connection->>'rtsp_path' ~* '[?&][^=]*(auth|token|key|pass|secret|signature)[^=]*=' or
        camera_attribution.rtsp_path_has_credentials(p_local_connection->>'rtsp_path'))) then
    raise exception 'invalid: reconnect stream identity must match discovery and contain no credentials';
  end if;
  -- Free the exact (org, IP, RTSP URL) slot before assigning it to the saved ID.
  update public.cameras set ip_address=null, mac_address=null, rtsp_url=null,
    onvif_service_url=null, onvif_profile_token=null, status='paused',
    device_info=jsonb_build_object('reassociated_to',p_saved_camera_id,
      'setup_dismissed_at',now(), 'reassociation_request_id',p_request_id)
    where id=p_candidate_camera_id;
  v_info := (coalesce(v_saved.device_info,'{}')
    - 'agent_identity' - 'onvif_epr' - 'cloud_provider' - 'cloud_device_id')
    || jsonb_strip_nulls(jsonb_build_object(
      'agent_identity',v_candidate.device_info->>'agent_identity',
      'onvif_epr',v_candidate.device_info->>'onvif_epr',
      'cloud_provider',v_candidate.device_info->>'cloud_provider',
      'cloud_device_id',v_candidate.device_info->>'cloud_device_id'));
  update public.cameras set ip_address=v_candidate.ip_address,
    mac_address=v_candidate.mac_address, rtsp_url=v_candidate.rtsp_url,
    onvif_service_url=v_candidate.onvif_service_url,
    onvif_profile_token=v_candidate.onvif_profile_token, device_info=v_info,
    last_seen_at=null
    where id=p_saved_camera_id returning * into v_saved;
  v_receipt := jsonb_build_object('request_id',p_request_id,'agent_id',p_agent_id,
    'saved_camera_id',p_saved_camera_id,'candidate_camera_id',p_candidate_camera_id,
    'saved_snapshot',public.camera_reconnect_snapshot(v_saved), 'local_connection',p_local_connection);
  insert into public.camera_reassociations(request_id, organization_id, agent_id,
    saved_camera_id,candidate_camera_id,expected_saved,expected_candidate,receipt)
    values(p_request_id,v_org,p_agent_id,p_saved_camera_id,p_candidate_camera_id,
      p_expected_saved,p_expected_candidate,v_receipt);
  perform public.audit_log_write(v_org,auth.uid(),null,'update','camera',p_saved_camera_id::text,
    jsonb_build_object('operation','camera_reassociation','request_id',p_request_id,
      'candidate_camera_id',p_candidate_camera_id,'agent_id',p_agent_id));
  return v_receipt;
end;
$$;
revoke all on function public.reassociate_saved_camera(uuid,uuid,uuid,uuid,jsonb,jsonb,jsonb) from public, anon;
grant execute on function public.reassociate_saved_camera(uuid,uuid,uuid,uuid,jsonb,jsonb,jsonb) to authenticated;

create or replace function public.redact_camera_label_text(p_before timestamptz, p_limit integer default 500)
returns integer
language plpgsql security definer
set search_path = ''
as $$
declare
  v_limit integer := least(greatest(coalesce(p_limit,500),1),1000);
  v_count integer;
begin
  if auth.role() is distinct from 'service_role' then
    raise exception 'forbidden: service role required';
  end if;
  if p_before is null or p_before > now() - interval '7 days' then
    raise exception 'invalid: cutoff must be at least 7 days ago';
  end if;
  with candidates as (
    select id from public.inference_results
    where status in ('approved','rejected')
      and summary->>'contract' = 'semantic-v1'
      and coalesce(reviewed_at,created_at) < p_before
      and (coalesce(summary#>>'{observed_label,visible_text}','') <> ''
        or coalesce(summary#>>'{quantity_evidence,label_text}','') <> '')
    order by coalesce(reviewed_at,created_at), id
    limit v_limit for update skip locked
  )
  update public.inference_results r
    set summary = jsonb_set(
      jsonb_set(r.summary,'{observed_label,visible_text}','""'::jsonb,false),
      '{quantity_evidence,label_text}','""'::jsonb,false)
    from candidates c where r.id=c.id;
  get diagnostics v_count = row_count;
  return v_count;
end $$;
revoke all on function public.redact_camera_label_text(timestamptz,integer)
  from public, anon, authenticated;
grant execute on function public.redact_camera_label_text(timestamptz,integer) to service_role;

update public.camera_reassociations
set receipt = jsonb_set(receipt,'{local_connection,rtsp_path}','null'::jsonb)
where receipt#>>'{local_connection,rtsp_path}' is not null
  and (receipt#>>'{local_connection,rtsp_path}' ~* '[?&][^=]*(auth|token|key|pass|secret|signature)[^=]*='
    or camera_attribution.rtsp_path_has_credentials(receipt#>>'{local_connection,rtsp_path}'));

notify pgrst, 'reload schema';
commit;
