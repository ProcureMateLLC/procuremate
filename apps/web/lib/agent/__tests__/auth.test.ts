import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { NextRequest } from 'next/server';

const { fromMock, setRequestScopeMock, enterRequestContextMock, isVersionSupportedMock } =
  vi.hoisted(() => ({
    fromMock: vi.fn(),
    setRequestScopeMock: vi.fn(),
    enterRequestContextMock: vi.fn(),
    isVersionSupportedMock: vi.fn(),
  }));

vi.mock('@/lib/supabase/service', () => ({
  createServiceRoleClient: () => ({ from: fromMock }),
}));
vi.mock('@/lib/observability/request-id', () => ({
  REQUEST_ID_HEADER: 'x-request-id',
  setRequestScope: setRequestScopeMock,
}));
vi.mock('@/lib/observability/request-context', () => ({
  enterRequestContext: enterRequestContextMock,
}));
vi.mock('@/lib/camera/server-availability', () => ({
  cameraAgentServerPolicy: {
    minimumVersion: '0.2.0',
    isVersionSupported: isVersionSupportedMock,
  },
}));

import { authenticateAgent, hashAgentToken } from '../auth';
import { AgentUpdateRequiredError } from '../auth-errors';

function request(token?: string, agentVersion?: string): NextRequest {
  return new Request('http://test/api/agent/heartbeat', {
    headers: token
      ? {
          authorization: `Bearer ${token}`,
          'x-request-id': 'request-123',
          ...(agentVersion ? { 'x-procuremate-agent-version': agentVersion } : {}),
        }
      : {},
  }) as unknown as NextRequest;
}

function authQuery(result: { data: unknown; error: unknown }) {
  const query = {
    select: vi.fn(() => query),
    eq: vi.fn(() => query),
    not: vi.fn(() => query),
    maybeSingle: vi.fn(() => Promise.resolve(result)),
  };
  return query;
}

beforeEach(() => {
  fromMock.mockReset();
  setRequestScopeMock.mockReset();
  enterRequestContextMock.mockReset();
  isVersionSupportedMock.mockReset();
  isVersionSupportedMock.mockReturnValue(true);
});

describe('authenticateAgent', () => {
  it('does not query storage when the bearer credential is missing', async () => {
    await expect(authenticateAgent(request())).resolves.toBeNull();
    expect(fromMock).not.toHaveBeenCalled();
  });

  it('returns the paired agent and scopes telemetry to the request id', async () => {
    const query = authQuery({
      data: {
        id: 'agent-1',
        organization_id: 'org-1',
        status: 'online',
        agent_version: '0.2.0',
      },
      error: null,
    });
    fromMock.mockReturnValue(query);

    await expect(authenticateAgent(request('secret-token'))).resolves.toEqual({
      agentId: 'agent-1',
      organizationId: 'org-1',
    });
    expect(query.eq).toHaveBeenCalledWith('token_hash', hashAgentToken('secret-token'));
    expect(query.select).toHaveBeenCalledWith('id, organization_id, status, agent_version');
    expect(isVersionSupportedMock).toHaveBeenCalledWith('0.2.0');
    expect(setRequestScopeMock).toHaveBeenCalledWith('request-123');
    expect(enterRequestContextMock).toHaveBeenCalledWith('request-123');
  });

  it('throws on an auth-store failure instead of misreporting valid credentials as rejected', async () => {
    fromMock.mockReturnValue(authQuery({ data: null, error: { message: 'database unavailable' } }));

    await expect(authenticateAgent(request('secret-token'))).rejects.toThrow(
      'Agent authentication lookup failed',
    );
  });

  it('rejects a revoked token before an operational route can revive it', async () => {
    fromMock.mockReturnValue(
      authQuery({
        data: {
          id: 'agent-1',
          organization_id: 'org-1',
          status: 'revoked',
          agent_version: '0.2.0',
        },
        error: null,
      }),
    );

    await expect(authenticateAgent(request('secret-token'))).resolves.toBeNull();
    expect(isVersionSupportedMock).not.toHaveBeenCalled();
  });

  it('distinguishes an outdated valid identity from a rejected credential', async () => {
    isVersionSupportedMock.mockReturnValue(false);
    fromMock.mockReturnValue(
      authQuery({
        data: {
          id: 'agent-1',
          organization_id: 'org-1',
          status: 'online',
          agent_version: '0.1.32',
        },
        error: null,
      }),
    );

    await expect(authenticateAgent(request('secret-token'))).rejects.toBeInstanceOf(
      AgentUpdateRequiredError,
    );
    expect(isVersionSupportedMock).toHaveBeenCalledWith('0.1.32');
  });

  it('accepts a supported replacement binary before its first heartbeat updates storage', async () => {
    isVersionSupportedMock.mockImplementation((version: string) => version === '0.2.0');
    fromMock.mockReturnValue(
      authQuery({
        data: {
          id: 'agent-1',
          organization_id: 'org-1',
          status: 'online',
          agent_version: '0.1.32',
        },
        error: null,
      }),
    );

    await expect(authenticateAgent(request('secret-token', '0.2.0'))).resolves.toEqual({
      agentId: 'agent-1',
      organizationId: 'org-1',
    });
    expect(isVersionSupportedMock).toHaveBeenCalledWith('0.2.0');
  });
});
