-- 20260709184242_ai_call_log_tokens_credits.sql
-- Per-call token + credit accounting on the AI usage meter.
--
-- The base ai_call_log (0005_ai_rate_cap) recorded only {org, occurred_at,
-- model, cost_estimate_usd}. The AI-usage surfaces (sidebar meter,
-- /settings/ai-usage, lib/claude/record-ai-call.ts) grew to attribute input /
-- output token counts and a derived credit cost per call, plus a `kind` tag
-- distinguishing the call site (chat / invoice OCR / vision / price research).
-- These four nullable columns back that; older rows stay null.
--
-- RECONCILIATION: these columns were applied to prod 2026-07-09 via MCP
-- (schema_migrations name `ai_call_log_tokens_credits`, version 20260709184242)
-- but the .sql was NEVER committed to the repo — unlike the two compliance
-- migrations it had no source anywhere in git history, so it is reconstructed
-- here from prod introspection (all four columns are plain nullable, no default,
-- no check constraint; RLS + the org-read policy are already established by
-- 0005/0008 and unchanged). Idempotent (ADD COLUMN IF NOT EXISTS) — a no-op
-- against prod, which already has these columns.

alter table public.ai_call_log
  add column if not exists input_tokens  integer,
  add column if not exists output_tokens integer,
  add column if not exists credits       integer,
  add column if not exists kind          text;
