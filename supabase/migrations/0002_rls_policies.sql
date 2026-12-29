-- =============================================================================
-- Row-level security: strict tenant isolation per organization.
-- Service role key bypasses RLS (used by the camera worker and trusted server code).
-- =============================================================================

alter table organizations enable row level security;
alter table users enable row level security;
alter table cameras enable row level security;
alter table zones enable row level security;
alter table inventory_items enable row level security;
alter table camera_events enable row level security;
alter table inventory_changes enable row level security;
alter table donations enable row level security;
alter table donation_line_items enable row level security;
alter table invoices enable row level security;
alter table discrepancies enable row level security;
alter table canonical_items enable row level security;

-- Canonical items are global read-only catalog visible to every authenticated user.
create policy "canonical_items readable by authenticated"
  on canonical_items for select
  to authenticated
  using (true);

-- Helper macro: for every per-org table, allow CRUD when the row's organization_id
-- matches the caller's. Service role automatically bypasses these policies.

create policy "orgs visible to members"
  on organizations for select to authenticated
  using (id = current_organization_id());

create policy "owners can update org"
  on organizations for update to authenticated
  using (
    id = current_organization_id()
    and exists (select 1 from users where id = auth.uid() and role = 'owner')
  );

create policy "users see own org members"
  on users for select to authenticated
  using (organization_id = current_organization_id());

create policy "owners manage users"
  on users for all to authenticated
  using (
    organization_id = current_organization_id()
    and exists (select 1 from users where id = auth.uid() and role in ('owner', 'manager'))
  )
  with check (organization_id = current_organization_id());

-- Generic per-org policies. Pattern: select/insert/update/delete only when
-- organization_id matches the caller's org.

do $$
declare
  t text;
  per_org_tables text[] := array[
    'cameras', 'zones', 'inventory_items',
    'camera_events', 'inventory_changes',
    'donations', 'donation_line_items',
    'invoices', 'discrepancies'
  ];
begin
  foreach t in array per_org_tables loop
    -- donation_line_items has no org column directly; handled separately below.
    if t = 'donation_line_items' then
      continue;
    end if;

    execute format($q$
      create policy "%1$s_select" on %1$s for select to authenticated
        using (organization_id = current_organization_id());
      create policy "%1$s_insert" on %1$s for insert to authenticated
        with check (organization_id = current_organization_id());
      create policy "%1$s_update" on %1$s for update to authenticated
        using (organization_id = current_organization_id())
        with check (organization_id = current_organization_id());
      create policy "%1$s_delete" on %1$s for delete to authenticated
        using (organization_id = current_organization_id());
    $q$, t);
  end loop;
end $$;

-- donation_line_items inherits org isolation through the parent donation.
create policy "donation_line_items_select"
  on donation_line_items for select to authenticated
  using (
    exists (
      select 1 from donations d
      where d.id = donation_id and d.organization_id = current_organization_id()
    )
  );
create policy "donation_line_items_write"
  on donation_line_items for all to authenticated
  using (
    exists (
      select 1 from donations d
      where d.id = donation_id and d.organization_id = current_organization_id()
    )
  )
  with check (
    exists (
      select 1 from donations d
      where d.id = donation_id and d.organization_id = current_organization_id()
    )
  );

-- Storage bucket policies — only allow access to snapshots within caller's org.
-- Filenames must be prefixed `org/<org_id>/...` for this policy to grant access.
create policy "snapshots_select"
  on storage.objects for select to authenticated
  using (
    bucket_id = 'snapshots'
    and (storage.foldername(name))[1] = 'org'
    and (storage.foldername(name))[2] = current_organization_id()::text
  );
create policy "snapshots_insert"
  on storage.objects for insert to authenticated
  with check (
    bucket_id = 'snapshots'
    and (storage.foldername(name))[1] = 'org'
    and (storage.foldername(name))[2] = current_organization_id()::text
  );
create policy "snapshots_delete"
  on storage.objects for delete to authenticated
  using (
    bucket_id = 'snapshots'
    and (storage.foldername(name))[1] = 'org'
    and (storage.foldername(name))[2] = current_organization_id()::text
  );
