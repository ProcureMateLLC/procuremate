-- =============================================================================
-- 0037_revoke_anon_execute_on_rpcs — close the unauthenticated execute hole.
--
-- The newer RPCs (0028/0029/0031/0034) and several helper/trigger functions
-- were created with the default PUBLIC execute grant, which leaks to the `anon`
-- role (advisor: anon_security_definer_function_executable). The gated RPCs
-- already deny anon at runtime (auth.uid() / current_organization_id() are
-- null), but exposing them on /rest/v1/rpc to unauthenticated callers is
-- needless attack surface. Apply the established 0009 pattern — revoke from
-- public+anon, (re)grant to authenticated — to every leaking function.
--
-- Trigger functions need no role grant at all (triggers run as the table
-- owner), so they are revoked from authenticated too.
-- service_role holds explicit grants on everything it needs and is untouched.
-- =============================================================================

-- ---- Gated SECURITY DEFINER RPCs + read helpers: anon off, authenticated on --
revoke execute on function public.accept_recommendation(uuid, text)                                              from anon, public;
grant  execute on function public.accept_recommendation(uuid, text)                                              to authenticated;

revoke execute on function public.accept_vision_detection(uuid, jsonb)                                           from anon, public;
grant  execute on function public.accept_vision_detection(uuid, jsonb)                                           to authenticated;

revoke execute on function public.apply_inventory_change_v2(uuid, integer, inventory_change_source_t, jsonb)     from anon, public;
grant  execute on function public.apply_inventory_change_v2(uuid, integer, inventory_change_source_t, jsonb)     to authenticated;

revoke execute on function public.bulk_apply_inventory_changes(jsonb)                                            from anon, public;
grant  execute on function public.bulk_apply_inventory_changes(jsonb)                                            to authenticated;

revoke execute on function public.confirm_invoice_parse(uuid, jsonb)                                             from anon, public;
grant  execute on function public.confirm_invoice_parse(uuid, jsonb)                                             to authenticated;

revoke execute on function public.confirm_reorder_threshold(uuid, integer)                                       from anon, public;
grant  execute on function public.confirm_reorder_threshold(uuid, integer)                                       to authenticated;

revoke execute on function public.create_inventory_item(uuid, text, integer, inventory_change_source_t, uuid)    from anon, public;
grant  execute on function public.create_inventory_item(uuid, text, integer, inventory_change_source_t, uuid)    to authenticated;

revoke execute on function public.dismiss_recommendation(uuid, text)                                             from anon, public;
grant  execute on function public.dismiss_recommendation(uuid, text)                                             to authenticated;

revoke execute on function public.resolve_conflict(uuid, jsonb)                                                  from anon, public;
grant  execute on function public.resolve_conflict(uuid, jsonb)                                                  to authenticated;

revoke execute on function public.role_has_capability(uuid, text)                                                from anon, public;
grant  execute on function public.role_has_capability(uuid, text)                                                to authenticated;

revoke execute on function public.set_org_setting(text, jsonb)                                                   from anon, public;
grant  execute on function public.set_org_setting(text, jsonb)                                                   to authenticated;

revoke execute on function public.snooze_recommendation(uuid, timestamptz)                                       from anon, public;
grant  execute on function public.snooze_recommendation(uuid, timestamptz)                                       to authenticated;

revoke execute on function public.soft_remove_inventory_item(uuid, text)                                         from anon, public;
grant  execute on function public.soft_remove_inventory_item(uuid, text)                                         to authenticated;

revoke execute on function public.unsnooze_recommendation(uuid)                                                  from anon, public;
grant  execute on function public.unsnooze_recommendation(uuid)                                                  to authenticated;

revoke execute on function public.update_inventory_metadata(uuid, text, text, uuid, integer)                     from anon, public;
grant  execute on function public.update_inventory_metadata(uuid, text, text, uuid, integer)                     to authenticated;

revoke execute on function public.upsert_item_identifier(uuid, identifier_type_t, text, uuid, text)              from anon, public;
grant  execute on function public.upsert_item_identifier(uuid, identifier_type_t, text, uuid, text)              to authenticated;

-- ---- Pure SQL read helpers (called directly by the app and internally) ------
revoke execute on function public.nil_uuid()                                                                     from anon, public;
grant  execute on function public.nil_uuid()                                                                     to authenticated;

revoke execute on function public.org_setting(uuid, text)                                                        from anon, public;
grant  execute on function public.org_setting(uuid, text)                                                        to authenticated;

revoke execute on function public.price_is_stale(timestamptz, uuid)                                              from anon, public;
grant  execute on function public.price_is_stale(timestamptz, uuid)                                              to authenticated;

revoke execute on function public.resolve_identifier(text, identifier_type_t)                                    from anon, public;
grant  execute on function public.resolve_identifier(text, identifier_type_t)                                    to authenticated;

-- ---- Trigger functions: invoked by the trigger as table owner, never via RPC.
-- No role needs EXECUTE — revoke from everyone exposed through PostgREST.
revoke execute on function public.demote_old_vendor_prices()        from anon, public, authenticated;
revoke execute on function public.set_updated_at()                  from anon, public, authenticated;
revoke execute on function public.touch_chat_thread()               from anon, public, authenticated;
revoke execute on function public.tr_open_conflict_freezes_urgency() from anon, public, authenticated;
revoke execute on function public.tr_resolved_conflict_unfreezes()  from anon, public, authenticated;
revoke execute on function public.tr_soft_remove_cancels_recs()     from anon, public, authenticated;
