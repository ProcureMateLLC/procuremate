-- Tighten cameras_org_ip_rtsp_unique to treat NULL rtsp_url as equal,
-- so ONVIF cameras whose stream URI extraction fails don't accumulate
-- duplicate rows across scan cycles. PostgreSQL 15+.
DROP INDEX IF EXISTS public.cameras_org_ip_rtsp_unique;
CREATE UNIQUE INDEX cameras_org_ip_rtsp_unique
  ON public.cameras (organization_id, ip_address, rtsp_url) NULLS NOT DISTINCT
  WHERE ip_address IS NOT NULL;
