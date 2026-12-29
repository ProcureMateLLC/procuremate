\i supabase/tests/setup.sql
begin;
select plan(3);

-- Synthetic fixtures only. No production data or paid model calls.
do $$
declare
  o uuid; u uuid; other_org uuid; other_user uuid; l uuid; r uuid; a uuid; c uuid;
  item uuid; product uuid; approved uuid := gen_random_uuid(); original_change uuid;
  start_ts timestamptz := date_trunc('month', now() at time zone 'utc') at time zone 'utc';
begin
  perform set_config('request.jwt.claim.role','service_role',true);
  select org_id,user_id into o,u from test_make_camera_org('camera_cost_query');
  select org_id,user_id into other_org,other_user from test_make_org('camera_cost_other');
  insert into locations(organization_id,name) values(o,'Building') returning id into l;
  insert into rooms(organization_id,location_id,name) values(o,l,'Supply') returning id into r;
  insert into agents(organization_id,name,token_hash,status)
    values(o,'Desktop','cost-query-test-token','online') returning id into a;
  insert into cameras(organization_id,label,connection_type,status,agent_ref,room_id,
    needs_credentials,frame_egress_acknowledged_at,frame_egress_acknowledged_by)
    values(o,'Supply','rtsp','active',a,r,false,now(),u) returning id into c;
  insert into canonical_items(canonical_name,vertical,category,unit_of_measure)
    values('Acme Test Water','other','supplies','bottle') returning id into product;
  insert into inventory_items(organization_id,room_id,canonical_item_id,display_name,quantity_on_hand,unit)
    values(o,r,product,'Acme Test Water',10,'bottle') returning id into item;
  insert into ai_call_log(organization_id,model,provider,kind,cost_micros,funded_by,occurred_at) values
    (o,'gemini-test','gemini','vision',1000000,'included',start_ts+interval '1 hour'),
    (o,'gemini-test','gemini','vision',1000000,'purchased',start_ts+interval '2 hours'),
    (o,'gemini-test','gemini','vision',null,'included',start_ts+interval '3 hours'),
    (o,'claude-test','anthropic','chat',500000,'included',start_ts+interval '4 hours'),
    (o,'gemini-test','gemini','vision',10000000,'included',start_ts-interval '1 second'),
    (other_org,'gemini-test','gemini','vision',20000000,'included',start_ts+interval '1 hour');
  insert into inference_results(id,organization_id,camera_id,agent_ref,source_room_id,
    captured_at,created_at,status,reviewed_by,reviewed_at,summary) values
    (approved,o,c,a,r,start_ts,start_ts+interval '1 hour','approved',u,now(),
      '{"contract":"semantic-v1","event_type":"take"}'),
    (gen_random_uuid(),o,c,a,r,start_ts,start_ts+interval '2 hours','needs_review',null,null,
      '{"contract":"semantic-v1","event_type":"unresolved_activity"}'),
    (gen_random_uuid(),o,c,a,r,start_ts,start_ts+interval '3 hours','rejected',u,now(),
      '{"review_resolution":"added_to_room"}');
  insert into inventory_changes(organization_id,inventory_item_id,inference_result_id,source,quantity_delta,created_by)
    values(o,item,approved,'camera',-1,u) returning id into original_change;
  insert into inventory_changes(organization_id,inventory_item_id,inference_result_id,source,quantity_delta,created_by,undo_of_change_id)
    values(o,item,approved,'correction',1,u,original_change);
  perform set_config('test.camera_cost.org',o::text,true);
  perform set_config('test.camera_cost.from',start_ts::text,true);
  perform set_config('test.camera_cost.to',(start_ts+interval '1 day')::text,true);
end $$;

-- Exact S10 SELECT from the scorecard, replacing only its three params values.
create temp view camera_cost_outcome as
-- S10. Camera cost per outcome. Scope: the test org; reads and cards created in the window.
with params as (
  select current_setting('test.camera_cost.org')::uuid as org,
         current_setting('test.camera_cost.from')::timestamptz as from_ts,
         current_setting('test.camera_cost.to')::timestamptz as to_ts
),
spend as (
  select count(*) as reads,
         count(*) filter (where l.cost_micros is null) as unpriced_reads,
         coalesce(sum(l.cost_micros), 0) as micros
  from public.ai_call_log l
  join params p on l.organization_id = p.org
  where l.provider = 'gemini'
    and l.kind = 'vision'
    and l.occurred_at >= p.from_ts and l.occurred_at < p.to_ts
),
cards as (
  select count(*) filter (where r.summary ->> 'contract' = 'semantic-v1'
                            and r.summary ->> 'event_type' is distinct from 'unresolved_activity') as product_cards,
         count(*) filter (where r.summary ->> 'event_type' = 'unresolved_activity') as questions,
         count(*) filter (where r.status = 'approved' and r.reviewed_by is not null) as approved_cards,
         count(*) filter (where r.summary ->> 'review_resolution' = 'added_to_room') as added_to_room
  from public.inference_results r
  join params p on r.organization_id = p.org
  where r.created_at >= p.from_ts and r.created_at < p.to_ts
),
changed as (
  select count(distinct c.inference_result_id) as approved_with_change
  from public.inventory_changes c
  join public.inference_results r on r.id = c.inference_result_id
  join params p on r.organization_id = p.org
  where r.created_at >= p.from_ts and r.created_at < p.to_ts
    and r.status = 'approved' and r.reviewed_by is not null
    and c.undo_of_change_id is null
),
credit as (
  select o.ai_included_micros - coalesce((
           select sum(l.cost_micros) from public.ai_call_log l
           where l.organization_id = o.id
             and l.funded_by = 'included'
             and l.occurred_at >= date_trunc('month', (now() at time zone 'utc')) at time zone 'utc'
         ), 0) as included_left_micros
  from public.organizations o
  join params p on o.id = p.org
)
select s.reads, s.unpriced_reads,
       round(s.micros / 1000000.0, 6) as usd,
       c.product_cards, c.questions, c.approved_cards, k.approved_with_change, c.added_to_room,
       round(s.micros / 1000000.0 / nullif(c.approved_cards, 0), 4) as usd_per_approved_card,
       round(s.micros / 1000000.0 / nullif(c.approved_cards + c.added_to_room, 0), 4) as usd_per_useful_card,
       round(s.reads::numeric / nullif(c.product_cards + c.questions, 0), 2) as reads_per_card,
       round(greatest(cr.included_left_micros, 0) / 1000000.0
             / nullif(s.micros / 1000000.0 / (extract(epoch from (p.to_ts - p.from_ts)) / 86400), 0), 1)
         as days_of_included_credit_left
from spend s, cards c, changed k, credit cr, params p;

select is((select to_jsonb(v)-'days_of_included_credit_left' from camera_cost_outcome v),
  '{"reads":3,"unpriced_reads":1,"usd":2,"product_cards":1,"questions":1,"approved_cards":1,
    "approved_with_change":1,"added_to_room":1,"usd_per_approved_card":2,"usd_per_useful_card":1,
    "reads_per_card":1.5}'::jsonb,
  'S10 scopes spend, separates semantic questions, and counts approval outcomes once');
select is((select days_of_included_credit_left from camera_cost_outcome),
  (select round((ai_included_micros-1500000)::numeric/1000000/2,1)
    from organizations where id=current_setting('test.camera_cost.org')::uuid),
  'credit projection includes other AI usage and excludes purchased/prior-month credit');
select set_config('test.camera_cost.from',(now()+interval '1 year')::text,true);
select set_config('test.camera_cost.to',(now()+interval '1 year 1 day')::text,true);
select is((select to_jsonb(v) from camera_cost_outcome v),
  '{"reads":0,"unpriced_reads":0,"usd":0,"product_cards":0,"questions":0,"approved_cards":0,
    "approved_with_change":0,"added_to_room":0,"usd_per_approved_card":null,"usd_per_useful_card":null,
    "reads_per_card":null,"days_of_included_credit_left":null}'::jsonb,
  'an empty positive-duration window has no invented rates or credit projection');
select * from finish();
rollback;
