import { describe, expect, it } from 'vitest';
import { evidenceGrantAgentId } from '../evidence-grant';

describe('evidenceGrantAgentId', () => {
  it.each([
    {
      name: 'original online',
      resultAgentStatus: 'online',
      cameraAgentId: 'successor',
      cameraAgentStatus: 'online',
      expected: 'original',
    },
    {
      name: 'revoked original with online successor',
      resultAgentStatus: 'revoked',
      cameraAgentId: 'successor',
      cameraAgentStatus: 'online',
      expected: 'successor',
    },
    {
      name: 'revoked original with offline successor',
      resultAgentStatus: 'revoked',
      cameraAgentId: 'successor',
      cameraAgentStatus: 'offline',
      expected: 'successor',
    },
    {
      name: 'camera still owned by original',
      resultAgentStatus: 'revoked',
      cameraAgentId: 'original',
      cameraAgentStatus: 'revoked',
      expected: 'original',
    },
    {
      name: 'same original id despite a different status read',
      resultAgentStatus: 'revoked',
      cameraAgentId: 'original',
      cameraAgentStatus: 'online',
      expected: 'original',
    },
    {
      name: 'successor also revoked',
      resultAgentStatus: 'revoked',
      cameraAgentId: 'successor',
      cameraAgentStatus: 'revoked',
      expected: 'original',
    },
    {
      name: 'camera unowned',
      resultAgentStatus: 'revoked',
      cameraAgentId: null,
      cameraAgentStatus: 'online',
      expected: 'original',
    },
    {
      name: 'original status unavailable',
      resultAgentStatus: null,
      cameraAgentId: 'successor',
      cameraAgentStatus: 'online',
      expected: 'original',
    },
    {
      name: 'successor status unavailable',
      resultAgentStatus: 'revoked',
      cameraAgentId: 'successor',
      cameraAgentStatus: null,
      expected: 'original',
    },
  ])('$name', ({ resultAgentStatus, cameraAgentId, cameraAgentStatus, expected }) => {
    expect(
      evidenceGrantAgentId({
        resultAgentId: 'original',
        resultAgentStatus,
        cameraAgentId,
        cameraAgentStatus,
      }),
    ).toBe(expected);
  });
});
