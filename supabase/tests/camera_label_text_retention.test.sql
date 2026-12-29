\i supabase/tests/setup.sql
begin;
select no_plan();

select has_function('public', 'redact_camera_label_text', array['timestamp with time zone','integer']);
select has_function('camera_attribution', 'rtsp_path_has_credentials', array['text']);

-- Keep these cases aligned with fixtures/camera/rtsp-credential-path-cases.json.
create temp table rtsp_cases(path text, has_credentials boolean);
insert into rtsp_cases select path, true
from unnest(array[
  '/user=admin_password=abc_channel=1_stream=0.sdp?real_stream',
  '/live?usr=admin&pwd=abc', '/videostream.cgi?user=admin&pwd=',
  '/cam?loginuse=admin&loginpas=abc', '/s?token=1', '/ch1?account=a&password=b',
  '/v?apikey=x', '/v?credential=x', '/v?p%77d=x'
]) path;
insert into rtsp_cases select path, false
from unnest(array[
  '/Streaming/Channels/101', '/cam/realmonitor?channel=1&subtype=0',
  '/h264Preview_01_main', '/stream1', '/live/ch00_0', '/videoMain', '/media/video1', '/onvif1'
]) path;
select is(camera_attribution.rtsp_path_has_credentials(path),has_credentials,
  'shared credential rule: ' || path) from rtsp_cases;
select ok(not camera_attribution.rtsp_path_has_credentials(null), 'missing stream paths are safe');
select ok(camera_attribution.rtsp_path_has_credentials('/live?USER_NAME=x'), 'query names are case insensitive');
select ok(camera_attribution.rtsp_path_has_credentials('/live?%=x'), 'encoded names fail closed');
select ok(not camera_attribution.rtsp_path_has_credentials('/live?channel=token'), 'values are not names');
-- The fixture database has no reconnect receipts, so this only proves the
-- empty case; production also had none on 2026-10-22.
select is((select count(*) from public.camera_reassociations
  where receipt#>>'{local_connection,rtsp_path}' is not null
    and camera_attribution.rtsp_path_has_credentials(receipt#>>'{local_connection,rtsp_path}')), 0::bigint,
  'migration leaves no credential path in existing reconnect receipts');

select ok(not has_function_privilege(role_name,'camera_attribution.rtsp_path_has_credentials(text)','execute'),
  role_name || ' cannot call the private credential helper')
from unnest(array['anon','authenticated','service_role']) role_name;
select ok(has_function_privilege('service_role','public.redact_camera_label_text(timestamptz,integer)','execute'),
  'service role can run retention');
select ok(not has_function_privilege(role_name,'public.redact_camera_label_text(timestamptz,integer)','execute'),
  role_name || ' cannot run retention')
from unnest(array['anon','authenticated']) role_name;

do $$
declare o uuid; u uuid; c uuid;
begin
  perform set_config('request.jwt.claim.role','service_role',true);
  select org_id,user_id into o,u from test_make_camera_org('label_text_retention');
  insert into cameras(organization_id,label,connection_type,status)
    values(o,'Shelf','rtsp','discovered') returning id into c;
  perform set_config('test.labels.org',o::text,true);
  perform set_config('test.labels.camera',c::text,true);
end $$;

create function pg_temp.reading(p_key text, p_status text, p_reviewed timestamptz,
  p_created timestamptz, p_summary jsonb default
  '{"contract":"semantic-v1","observed_label":{"visible_text":"Sensitive label","identity_readable":true},"quantity_evidence":{"label_text":"Sensitive quantity label","before":3,"after":2},"semantic":{"quantity":1,"direction":"taken"},"keep":"receipt"}')
returns uuid language plpgsql as $$
declare v_id uuid;
begin
  insert into inference_results(organization_id,camera_id,agent_request_id,captured_at,created_at,
    reviewed_at,summary,deltas,status)
  values(current_setting('test.labels.org')::uuid,current_setting('test.labels.camera')::uuid,
    p_key,p_created,p_created,p_reviewed,p_summary,'[]',p_status) returning id into v_id;
  return v_id;
end $$;

select pg_temp.reading('approved-old','approved',now()-interval '100 days',now()-interval '110 days');
select pg_temp.reading('rejected-old','rejected',now()-interval '100 days',now()-interval '110 days');
select pg_temp.reading('pending-old','pending',null,now()-interval '110 days');
select pg_temp.reading('needs-review-old','needs_review',null,now()-interval '110 days');
select pg_temp.reading('approved-new','approved',now()-interval '89 days',now()-interval '110 days');
select pg_temp.reading('non-semantic','approved',now()-interval '100 days',now()-interval '110 days',
  '{"contract":"legacy","observed_label":{"visible_text":"Keep legacy"}}');
select pg_temp.reading('only-one-key','approved',null,now()-interval '110 days',
  '{"contract":"semantic-v1","observed_label":{"visible_text":"Old label"}}');
create temp table before_labels as select id,summary,status,reviewed_at,created_at
  from inference_results where organization_id=current_setting('test.labels.org')::uuid;

select throws_ok($$select public.redact_camera_label_text(null,500)$$, 'P0001',
  'invalid: cutoff must be at least 7 days ago', 'null cutoff is rejected');
select throws_ok($$select public.redact_camera_label_text(now()-interval '6 days',500)$$, 'P0001',
  'invalid: cutoff must be at least 7 days ago', 'recent cutoff is rejected');
select is(public.redact_camera_label_text(now()-interval '90 days',500),3,'redacts only reviewed old semantic labels');
select is((select count(*) from inference_results where agent_request_id in ('approved-old','rejected-old')
  and summary#>>'{observed_label,visible_text}'='' and summary#>>'{quantity_evidence,label_text}'=''),2::bigint,
  'clears both strings on approved and rejected rows');
select ok((select not summary ? 'quantity_evidence' and summary#>>'{observed_label,visible_text}'=''
  from inference_results where agent_request_id='only-one-key'),'does not create missing keys');
select is((select count(*) from inference_results r join before_labels b using(id)
  where r.agent_request_id in ('pending-old','needs-review-old','approved-new','non-semantic') and r.summary=b.summary),
  4::bigint,'preserves pending, needs-review, recent and non-semantic readings');
select is((select count(*) from inference_results r join before_labels b using(id)
  where r.status=b.status and r.reviewed_at is not distinct from b.reviewed_at
  and r.created_at=b.created_at),7::bigint,
  'does not change lifecycle timestamps');
select is((select summary #- '{observed_label,visible_text}' #- '{quantity_evidence,label_text}' from inference_results where agent_request_id='approved-old'),
  (select summary #- '{observed_label,visible_text}' #- '{quantity_evidence,label_text}' from before_labels where id=(select id from inference_results where agent_request_id='approved-old')),
  'preserves product, count, direction and other receipt data');
select is(public.redact_camera_label_text(now()-interval '90 days',500),0,'second run is idempotent');

select pg_temp.reading('limit-'||n,'approved',now()-interval '100 days',now()-interval '110 days')
  from generate_series(1,1002) n;
select is(public.redact_camera_label_text(now()-interval '90 days',2000),1000,'caps a batch at 1000');
select is(public.redact_camera_label_text(now()-interval '90 days',0),1,'clamps a nonpositive limit to one');
select is(public.redact_camera_label_text(now()-interval '90 days',null),1,'null limit defaults safely');

select set_config('request.jwt.claim.role','authenticated',true);
select throws_ok($$select public.redact_camera_label_text(now()-interval '90 days',500)$$,'P0001',
  'forbidden: service role required','definer checks the claimed caller role');
set local role authenticated;
select throws_ok($$select public.redact_camera_label_text(now()-interval '90 days',500)$$,'42501',null,
  'authenticated cannot execute retention');
reset role;
set local role anon;
select throws_ok($$select public.redact_camera_label_text(now()-interval '90 days',500)$$,'42501',null,
  'anonymous cannot execute retention');
reset role;

-- The authenticated RPC is callable without the web validator. Every probe
-- rolls back its reconnect so all cases exercise the same untouched fixture.
\ir fixtures/camera_reassociation.sql
grant select on rtsp_cases to authenticated;
create function pg_temp.probe_reconnect_path(p_path text) returns text language plpgsql as $$
begin
  perform public.reassociate_saved_camera(
    'b5670000-0000-4000-8000-000000000001',
    'b5660000-0000-4000-8000-000000000001',
    'b5660000-0000-4000-8000-000000000002',
    'b5630000-0000-4000-8000-000000000001',
    (select snapshot from public.test_reconnect_snapshots where id='b5660000-0000-4000-8000-000000000001'),
    (select snapshot from public.test_reconnect_snapshots where id='b5660000-0000-4000-8000-000000000002'),
    jsonb_build_object('identity_key','ip:192.168.5.2','ip','192.168.5.2',
      'mac',null,'onvif_epr',null,'rtsp_port',554,'rtsp_scheme','rtsp','rtsp_path',p_path));
  raise sqlstate 'ZX001';
exception when sqlstate 'ZX001' then return 'accepted';
  when others then return sqlerrm;
end $$;
select test_set_auth_uid('b5620000-0000-4000-8000-000000000001');
select is(pg_temp.probe_reconnect_path(path),
  case when has_credentials
    then 'invalid: reconnect stream identity must match discovery and contain no credentials'
    else 'accepted' end,
  'direct authenticated reconnect: ' || path) from rtsp_cases;
select is(pg_temp.probe_reconnect_path(null),'accepted','direct reconnect permits no saved path');
-- The shared Helper rule accepts these; the RPC keeps the broader name check
-- beside it (fixtures/camera/rtsp-credential-path-cases.json server_refused).
select is(pg_temp.probe_reconnect_path(path),
  'invalid: reconnect stream identity must match discovery and contain no credentials',
  'direct authenticated reconnect refuses: ' || path)
from unnest(array['/live?channel=1?password=x', '/live?a=b&c=d?token=x', '/live&apikey=x',
  '/live&signature=x', '/live&tokenid=x', '/live&passcode=1234']) path;
reset role;
select is((select count(*) from public.camera_reassociations
  where organization_id='b5610000-0000-4000-8000-000000000001'),0::bigint,
  'credential attempts do not persist receipts; clean test probes roll back');

select * from finish();
rollback;
