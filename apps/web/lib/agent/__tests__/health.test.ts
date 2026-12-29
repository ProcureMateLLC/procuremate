import { describe, expect, it } from 'vitest';
import { buildAgentHealthRow } from '../health';

const base = {
  agentId: 'agent-1',
  organizationId: 'org-1',
  reportedAt: '2026-10-18T19:00:00.000Z',
};

describe('buildAgentHealthRow', () => {
  it('keeps what a Helper said about reading and what it holds, nothing else', () => {
    expect(
      buildAgentHealthRow({
        ...base,
        recognitionReady: false,
        recognitionFault: 'Camera recognition is paused.',
        parked: { kind: 'counted', parked: { plan_required: 2 } },
      }),
    ).toEqual({
      agent_id: 'agent-1',
      organization_id: 'org-1',
      reported_at: '2026-10-18T19:00:00.000Z',
      recognition_ready: false,
      recognition_fault: 'Camera recognition is paused.',
      parked_results: { plan_required: 2 },
    });
  });

  it('records an older Helper that says nothing as unknown, not as reading', () => {
    expect(
      buildAgentHealthRow({
        ...base,
        parked: { kind: 'malformed' },
      }),
    ).toEqual({
      agent_id: 'agent-1',
      organization_id: 'org-1',
      reported_at: '2026-10-18T19:00:00.000Z',
      recognition_ready: null,
      recognition_fault: null,
      parked_results: {},
    });
  });

  it('drops a fault from a Helper that says it is reading', () => {
    expect(
      buildAgentHealthRow({
        ...base,
        recognitionReady: true,
        recognitionFault: 'stale sentence',
        parked: { kind: 'absent' },
      }),
    ).toMatchObject({ recognition_ready: true, recognition_fault: null });
  });
});
