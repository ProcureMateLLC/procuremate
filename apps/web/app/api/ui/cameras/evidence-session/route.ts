import { z } from 'zod';
import { getSession } from '@/lib/auth/session';
import { hasCapability } from '@/lib/auth/capabilities';
import { assertSameOrigin } from '@/lib/api/csrf';
import { fail, failInternal, fromError, ok } from '@/lib/api/respond';
import { readBoundedJson } from '@/lib/api/read-bounded-body';
import { createEvidenceAssertion, evidenceRequestIdSchema } from '@/lib/camera/bridge-session';
import { evidenceGrantAgentId } from '@/lib/camera/evidence-grant';
import { getEnv } from '@/lib/env';
import { checkRateLimit, rateLimiters } from '@/lib/rate-limit';
import { createClient } from '@/lib/supabase/server';

export const dynamic = 'force-dynamic';
const bodySchema = z
  .object({
    agent_id: z.string().uuid(),
    agent_request_id: evidenceRequestIdSchema,
  })
  .strict();

/** Authorize local pictures for one existing event, including after review. */
export async function POST(request: Request) {
  try {
    const csrf = assertSameOrigin(request);
    if (csrf) return csrf;
    const session = await getSession();
    if (!session) return fail('Unauthorized', 401);
    const limited = await checkRateLimit(rateLimiters.standard, session.userId);
    if (limited) return limited;

    const sb = await createClient();
    if (!(await hasCapability(sb, session.userId, 'vision.accept'))) {
      return fail('You cannot view camera review pictures.', 403, 'forbidden');
    }
    const body = bodySchema.parse(await readBoundedJson(request, 4 * 1024));
    const { data: event, error } = await sb
      .from('inference_results')
      .select('id, camera_id')
      .eq('organization_id', session.organizationId)
      .eq('agent_ref', body.agent_id)
      .eq('agent_request_id', body.agent_request_id)
      .maybeSingle();
    if (error) return failInternal(error);
    if (!event) return fail('Camera review pictures are unavailable.', 404, 'not_found');

    const { data: resultAgent, error: resultAgentError } = await sb
      .from('agents')
      .select('id, status')
      .eq('organization_id', session.organizationId)
      .eq('id', body.agent_id)
      .maybeSingle();
    if (resultAgentError) return failInternal(resultAgentError);
    const { data: camera, error: cameraError } = await sb
      .from('cameras')
      .select('agent_ref')
      .eq('organization_id', session.organizationId)
      .eq('id', event.camera_id)
      .maybeSingle();
    if (cameraError) return failInternal(cameraError);

    let cameraAgentStatus: string | null = null;
    if (camera?.agent_ref && camera.agent_ref !== body.agent_id) {
      const { data: cameraAgent, error: cameraAgentError } = await sb
        .from('agents')
        .select('id, status')
        .eq('organization_id', session.organizationId)
        .eq('id', camera.agent_ref)
        .maybeSingle();
      if (cameraAgentError) return failInternal(cameraAgentError);
      cameraAgentStatus = cameraAgent?.status ?? null;
    }

    const signed = createEvidenceAssertion(
      {
        agent_id: evidenceGrantAgentId({
          resultAgentId: body.agent_id,
          resultAgentStatus: resultAgent?.status ?? null,
          cameraAgentId: camera?.agent_ref ?? null,
          cameraAgentStatus,
        }),
        agent_request_id: body.agent_request_id,
        organization_id: session.organizationId,
        user_id: session.userId,
      },
      getEnv().SUPABASE_SERVICE_ROLE_KEY,
    );
    return ok({ assertion: signed.assertion, expires_at: signed.expiresAt });
  } catch (error) {
    return fromError(error);
  }
}
