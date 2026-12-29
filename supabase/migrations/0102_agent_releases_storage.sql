-- 0102_agent_releases_storage.sql
-- Private bucket for the on-site agent (Camera Helper) installers. The release
-- CI uploads the signed Windows + macOS binaries under <version>/<asset> and a
-- `latest.json` manifest at the bucket root. The in-app /camera/download page
-- never reads the bucket directly: the /api/agent-release route (service role)
-- reads latest.json and hands back short-lived signed URLs.
--
-- No RLS policy is added on purpose. storage.objects has RLS enabled globally,
-- so with NO policy authenticated users cannot read this bucket directly — only
-- the service-role client (which bypasses RLS) can, which is exactly the
-- signed-URL access model we want. The installers are the same for every tenant,
-- so there's no per-org folder scoping here (unlike chat-attachments/snapshots).
--
-- UPLOAD SIZE LIMIT (operator action required, NOT settable from a migration):
-- The agent installer is large (~125 MB for the slim serverless build). The
-- project-global Storage upload limit defaults to 50 MB, so installer uploads
-- 413 ("object exceeded the maximum allowed size") until it is raised. Set the
-- GLOBAL limit to >= the installer size (256 MB is the current prod value) via
-- Dashboard → Storage → Settings, or the Management API:
--   PATCH /v1/projects/{ref}/config/storage  { "fileSizeLimit": 268435456 }
-- We deliberately do NOT set this bucket's own file_size_limit (it stays null →
-- inherits the global). Supabase requires the global limit to be strictly
-- greater than any bucket's own limit, so hard-capping the bucket at 256 MB
-- while the global is also 256 MB would itself trip the very conflict this note
-- exists to prevent. Leave it null and govern size via the global limit.

insert into storage.buckets (id, name, public)
values ('releases', 'releases', false)
on conflict (id) do nothing;
