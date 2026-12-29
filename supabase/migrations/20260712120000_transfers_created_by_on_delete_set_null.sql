-- PM-323: Fix "Database error deleting user" — FK constraints block auth.users deletion.
--
-- Deleting a user from the Supabase dashboard removes the auth.users row, which CASCADEs
-- into public.users (the profile row). Deleting that profile row then fires every FK that
-- references public.users(id). All actor columns already use ON DELETE SET NULL (audit_log,
-- inventory_changes, invoices, invitations, organizations, recommendations, vendors, ...)
-- or an intentional CASCADE (chat_threads) — except one.
--
-- transfers.created_by was defined in 0078_transfer_event.sql as
--   `created_by uuid references users(id)`
-- with no ON DELETE clause, so it defaulted to NO ACTION. This is the sole constraint that
-- blocks the cascade: any user who ever created a transfer becomes undeletable, producing
-- "Database error deleting user."
--
-- transfers.created_by is the actor on an inventory-history row and is already nullable, so
-- the correct semantics are SET NULL: preserve the transfer record (never erase inventory
-- history) and anonymize the actor when the user is deleted — matching every sibling actor
-- column. This does not cascade-delete any history.

alter table public.transfers
  drop constraint transfers_created_by_fkey,
  add constraint transfers_created_by_fkey
    foreign key (created_by) references public.users(id) on delete set null;
