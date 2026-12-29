import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';
import { POST as postHeartbeat } from '../heartbeat/route';
import { POST as postResults } from '../results/route';
import { POST as postUnlink } from '../unlink/route';
import { POST as postRecognize } from '../recognize/route';
import { GET as getModels } from '../models/route';
import { GET as getCameras } from '../cameras/route';
import { POST as postDiscovered } from '../cameras/discovered/route';
import { GET as getReassociations } from '../cameras/reassociations/route';
import { GET as getSetupSession, POST as postSetupSession } from '../cameras/setup-session/route';
import { POST as postAuthorize } from '../bridge/authorize/route';
import { POST as postViewAuthorize } from '../bridge/view-authorize/route';
import { POST as postEvidenceAuthorize } from '../bridge/evidence-authorize/route';
import { GET as getUpdate } from '../update/route';

const { fromMock, rpcMock, checkRateLimitMock } = vi.hoisted(() => ({
  fromMock: vi.fn(),
  rpcMock: vi.fn(),
  checkRateLimitMock: vi.fn(),
}));

vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({ from: fromMock, rpc: rpcMock }),
}));
vi.mock('@/lib/camera/server-availability', () => ({
  cameraAgentServerPolicy: {
    minimumVersion: '0.3.0',
    isVersionSupported: (version: string) => version === '0.3.0',
  },
}));
vi.mock('@/lib/rate-limit', () => ({
  checkRateLimit: checkRateLimitMock,
  getClientIp: () => '192.0.2.1',
  rateLimiters: { standard: {}, webhook: {}, ai: {} },
}));
vi.mock('@/lib/logger', () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock('@/lib/observability/request-id', () => ({
  REQUEST_ID_HEADER: 'x-request-id',
  setRequestScope: vi.fn(),
}));
vi.mock('@/lib/observability/request-context', () => ({ enterRequestContext: vi.fn() }));
vi.mock('@/lib/push/dispatch', () => ({ notifyOrgNeedsReview: vi.fn() }));

type Handler = (request: NextRequest) => Promise<Response>;
interface Route {
  path: string;
  method: 'GET' | 'POST';
  handler: Handler;
}

// Include every authenticateAgent consumer: none may translate the upgrade gate
// to 401 (identity deletion) or a permanent 4xx (queued-result deletion).
const routes: Route[] = [
  { path: 'heartbeat', method: 'POST', handler: postHeartbeat },
  { path: 'results', method: 'POST', handler: postResults },
  { path: 'unlink', method: 'POST', handler: postUnlink },
  { path: 'recognize', method: 'POST', handler: postRecognize },
  { path: 'models', method: 'GET', handler: getModels },
  { path: 'cameras', method: 'GET', handler: getCameras },
  { path: 'cameras/discovered', method: 'POST', handler: postDiscovered },
  {
    path: 'cameras/reassociations',
    method: 'GET',
    handler: getReassociations,
  },
  {
    path: 'cameras/setup-session',
    method: 'GET',
    handler: getSetupSession,
  },
  {
    path: 'cameras/setup-session',
    method: 'POST',
    handler: postSetupSession,
  },
  { path: 'bridge/authorize', method: 'POST', handler: postAuthorize },
  {
    path: 'bridge/view-authorize',
    method: 'POST',
    handler: postViewAuthorize,
  },
  {
    path: 'bridge/evidence-authorize',
    method: 'POST',
    handler: postEvidenceAuthorize,
  },
  { path: 'update', method: 'GET', handler: getUpdate },
];

const identity = {
  id: 'agent-1',
  organization_id: 'org-1',
  status: 'online',
  agent_version: '0.2.3',
};

function authQuery(data: unknown = identity, error: unknown = null) {
  const query = {
    select: vi.fn(() => query),
    eq: vi.fn(() => query),
    not: vi.fn(() => query),
    maybeSingle: vi.fn().mockResolvedValue({ data, error }),
  };
  return query;
}

function request(route: Route, version = '0.2.3'): NextRequest {
  return new Request(`http://test/api/agent/${route.path}`, {
    method: route.method,
    headers: { Authorization: 'Bearer valid-token', 'X-ProcureMate-Agent-Version': version },
  }) as NextRequest;
}

async function call(route: Route, version?: string) {
  return route.handler(request(route, version));
}

beforeEach(() => {
  vi.clearAllMocks();
  fromMock.mockReturnValue(authQuery());
  checkRateLimitMock.mockResolvedValue(null);
});

describe('operational Helper upgrade cutoff', () => {
  it.each(routes)(
    '$method $path preserves a valid old identity without granting access',
    async (route) => {
      const response = await call(route);

      expect(response.status).toBe(503);
      expect(await response.json()).toEqual({
        ok: false,
        error: {
          code: 'helper_update_required',
          message:
            'Update ProcureMate Desktop to the latest version, then restart camera monitoring.',
        },
      });
      expect(fromMock).toHaveBeenCalledExactlyOnceWith('agents');
      expect(rpcMock).not.toHaveBeenCalled();
      expect(checkRateLimitMock).not.toHaveBeenCalled();
    },
  );

  it.each(routes)('$method $path keeps auth-store outages retryable', async (route) => {
    fromMock.mockReturnValue(authQuery(null, { message: 'database unavailable' }));

    const response = await call(route);

    expect(response.status).toBe(503);
    expect(await response.json()).not.toMatchObject({
      error: { code: 'helper_update_required' },
    });
    expect(fromMock).toHaveBeenCalledExactlyOnceWith('agents');
    expect(rpcMock).not.toHaveBeenCalled();
    expect(checkRateLimitMock).not.toHaveBeenCalled();
  });

  it.each([null, { ...identity, status: 'revoked' }])(
    'keeps a missing/revoked identity unauthorized',
    async (data) => {
      fromMock.mockReturnValue(authQuery(data));

      const response = await call(routes[0]!);

      expect(response.status).toBe(401);
      expect(rpcMock).not.toHaveBeenCalled();
      expect(checkRateLimitMock).not.toHaveBeenCalled();
    },
  );

  it('accepts the same token from an updated runtime before its stored version catches up', async () => {
    const limited = new Response(null, { status: 429 });
    checkRateLimitMock.mockResolvedValue(limited);

    expect(await call(routes[0]!, '0.3.0')).toBe(limited);
    expect(checkRateLimitMock).toHaveBeenCalledExactlyOnceWith({}, 'agent-1');
  });
});
