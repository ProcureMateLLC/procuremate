-- =============================================================================
-- 0027_inventory_conflicts — typed conflict records (vision_vs_chat,
-- vision_vs_vision) + denormalized urgency_frozen flag on inventory_items
-- maintained by AFTER INSERT and AFTER UPDATE OF resolved_at triggers.
-- =============================================================================

create type conflict_type_t as enum ('vision_vs_chat', 'vision_vs_vision');

create table inventory_conflicts (
  id                  uuid primary key default uuid_generate_v4(),
  inventory_item_id   uuid not null references inventory_items(id) on delete cascade,
  organization_id     uuid not null references organizations(id) on delete cascade,
  conflict_type       conflict_type_t not null,
  value_a             jsonb not null,
  value_b             jsonb not null,
  opened_at           timestamptz not null default now(),
  resolved_at         timestamptz null,
  resolved_by         uuid null references users(id) on delete set null,
  resolution          jsonb null
);

create index inventory_conflicts_open_idx
  on inventory_conflicts(organization_id, opened_at desc)
  where resolved_at is null;

alter table inventory_items
  add column urgency_frozen   boolean not null default false,
  add column conflict_open_id uuid null references inventory_conflicts(id);

create or replace function tr_open_conflict_freezes_urgency()
returns trigger language plpgsql as $$
begin
  if NEW.resolved_at is null then
    update inventory_items
       set urgency_frozen = true, conflict_open_id = NEW.id
     where id = NEW.inventory_item_id;
  end if;
  return NEW;
end $$;

create trigger trg_open_conflict_freezes_urgency
  after insert on inventory_conflicts
  for each row execute function tr_open_conflict_freezes_urgency();

create or replace function tr_resolved_conflict_unfreezes()
returns trigger language plpgsql as $$
begin
  if OLD.resolved_at is null and NEW.resolved_at is not null then
    if not exists (
      select 1 from inventory_conflicts
       where inventory_item_id = NEW.inventory_item_id
         and resolved_at is null
         and id <> NEW.id
    ) then
      update inventory_items
         set urgency_frozen = false, conflict_open_id = null
       where id = NEW.inventory_item_id;
    end if;
  end if;
  return NEW;
end $$;

create trigger trg_resolved_conflict_unfreezes
  after update of resolved_at on inventory_conflicts
  for each row execute function tr_resolved_conflict_unfreezes();

alter table inventory_conflicts enable row level security;
create policy inventory_conflicts_select on inventory_conflicts
  for select to authenticated
  using (organization_id = current_organization_id());
create policy inventory_conflicts_no_direct_writes on inventory_conflicts
  for all to authenticated using (false) with check (false);
