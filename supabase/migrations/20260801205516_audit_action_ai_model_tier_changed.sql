-- 20260801205516_audit_action_ai_model_tier_changed.sql
--
-- The AI settings surface no longer edits a monthly call cap; it selects a
-- model tier. 'ai_cap_changed' stays in the enum because existing audit rows
-- reference it, but no code path emits it any more.
--
-- Note the type is `audit_action_t`, not `audit_action`.
alter type public.audit_action_t add value if not exists 'ai_model_tier_changed';
