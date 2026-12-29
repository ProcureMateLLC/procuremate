-- 0022_camera_failed_timeout_and_nvr.sql
-- Distinguish "camera found but stream timed out" from generic failed_unreachable
-- so the discovery UI can show actionable copy.
ALTER TYPE camera_credential_trial_t ADD VALUE IF NOT EXISTS 'failed_timeout';

-- NVR multi-channel: cameras_org_ip_unique was (org, ip) — that blocks one NVR
-- exposing multiple channels from a single LAN IP. Replace with
-- (org, ip, rtsp_url) so each channel can have its own row.
DROP INDEX IF EXISTS public.cameras_org_ip_unique;
CREATE UNIQUE INDEX cameras_org_ip_rtsp_unique
  ON public.cameras (organization_id, ip_address, rtsp_url)
  WHERE ip_address IS NOT NULL;
