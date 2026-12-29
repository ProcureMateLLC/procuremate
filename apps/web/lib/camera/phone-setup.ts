import { z } from 'zod';
import { boundingBoxSchema } from '@/lib/validation/schemas';
import { isWholeFrameMonitoringBox } from '@/lib/cameras/monitoring-area';

export const PHONE_SETUP_MIN_AGENT_VERSION = '0.2.1';

/** The phone and Helper use the authenticated tenant, never a caller-selected ID. */
export function isPhoneSetupAvailable(
  organizationId: string,
  config: {
    CAMERA_PHONE_SETUP_ENABLED: string;
    CAMERA_PHONE_SETUP_ORGANIZATION_IDS?: string;
  },
): boolean {
  if (config.CAMERA_PHONE_SETUP_ENABLED === 'true') return true;
  if (!organizationId) return false;
  return (config.CAMERA_PHONE_SETUP_ORGANIZATION_IDS ?? '')
    .split(',')
    .some((id) => id.trim().toLowerCase() === organizationId.toLowerCase());
}

/** No DNS, URL, IPv6 scope, loopback or link-local target can enter the LAN transport. */
function isPrivateIPv4(address: string): boolean {
  const parts = address.split('.');
  if (
    parts.length !== 4 ||
    parts.some((part) => !/^(0|[1-9][0-9]{0,2})$/.test(part) || Number(part) > 255)
  )
    return false;
  const [a, b] = parts.map(Number);
  return (
    a === 10 || (a === 172 && b !== undefined && b >= 16 && b <= 31) || (a === 192 && b === 168)
  );
}

export const phoneSetupEndpointSchema = z
  .object({
    address: z.string().refine(isPrivateIPv4),
    port: z.number().int().min(1024).max(65535),
    certificate_sha256: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

export const phoneSetupBoxSchema = boundingBoxSchema
  .strict()
  .refine(
    (box) => box.width >= 0.05 && box.height >= 0.05 && !isWholeFrameMonitoringBox(box),
    'Draw a box around just the shelf to watch.',
  );

export const phoneSetupStartSchema = z
  .object({
    request_id: z.string().uuid(),
    agent_id: z.string().uuid(),
    nonce: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

export const phoneSetupReceiptSchema = z
  .object({
    id: z.string().uuid(),
    agent_id: z.string().uuid(),
    state: z.enum(['armed', 'ready', 'authorized', 'prepared', 'committed', 'revoked', 'expired']),
    expires_at: z.string().datetime({ offset: true }),
    endpoint: phoneSetupEndpointSchema.nullable(),
    prepared: z
      .object({
        camera_id: z.string().uuid(),
        room_id: z.string().uuid(),
        monitoring_box: phoneSetupBoxSchema,
      })
      .strict()
      .nullable(),
    committed_camera_id: z.string().uuid().nullable(),
  })
  .strict();

const sessionFields = { session_id: z.string().uuid() };
export const phoneSetupAgentCommandSchema = z.discriminatedUnion('action', [
  z
    .object({ ...sessionFields, action: z.literal('endpoint'), endpoint: phoneSetupEndpointSchema })
    .strict(),
  z
    .object({
      ...sessionFields,
      action: z.literal('authorize'),
      assertion: z.string().min(32).max(4096),
      authorization_id: z.string().uuid(),
    })
    .strict(),
  z
    .object({
      ...sessionFields,
      action: z.literal('prepare'),
      camera_id: z.string().uuid(),
      room_id: z.string().uuid(),
      monitoring_box: phoneSetupBoxSchema,
      frame_age_ms: z.number().min(0).max(3000),
    })
    .strict(),
  z.object({ ...sessionFields, action: z.literal('revoke') }).strict(),
]);
