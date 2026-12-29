/** Only an exact facility-approved tenant may send camera clips to the provider. */
export function isClipEgressAuthorized(
  organizationId: string,
  config: { CAMERA_CLIP_EGRESS_ORGANIZATION_IDS?: string },
): boolean {
  const organization = organizationId.trim().toLowerCase();
  if (!organization) return false;
  return (config.CAMERA_CLIP_EGRESS_ORGANIZATION_IDS ?? '')
    .split(',')
    .some((entry) => entry.trim().toLowerCase() === organization);
}

export const CLIP_EGRESS_AUTHORIZATION_MESSAGE =
  "Camera clip reading isn't switched on for this workspace yet. ProcureMate turns it on after your facility approves sending camera clips to Google Gemini. Ask ProcureMate to switch it on.";
