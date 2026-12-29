import { describe, expect, it } from 'vitest';
import { canOfferWrongWorkspaceSwitch, runtimeWorkspaceLink } from '../runtime-workspace-link';

const THIS = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

describe('runtimeWorkspaceLink', () => {
  it('says which workspace this computer’s runtime is linked to', () => {
    expect(runtimeWorkspaceLink({ paired: true, agentId: THIS }, [THIS])).toBe('this_workspace');
    // Ids compare case-insensitively: Desktop and Postgres may differ in case.
    expect(runtimeWorkspaceLink({ paired: true, agentId: THIS.toUpperCase() }, [THIS])).toBe(
      'this_workspace',
    );
    expect(runtimeWorkspaceLink({ paired: true, agentId: OTHER }, [THIS])).toBe('other_workspace');
  });

  it('knows nothing without a paired runtime that reports its id, or without the id list', () => {
    expect(runtimeWorkspaceLink(null, [THIS])).toBe('unknown');
    expect(runtimeWorkspaceLink({ paired: false, agentId: THIS }, [THIS])).toBe('unknown');
    // A Desktop older than Release B sends no agentId.
    expect(runtimeWorkspaceLink({ paired: true }, [THIS])).toBe('unknown');
    expect(runtimeWorkspaceLink({ paired: true, agentId: null }, [THIS])).toBe('unknown');
    expect(runtimeWorkspaceLink({ paired: true, agentId: THIS }, undefined)).toBe('unknown');
  });
});

describe('canOfferWrongWorkspaceSwitch', () => {
  it('offers the switch only when this computer’s own runtime is the one refused', () => {
    expect(canOfferWrongWorkspaceSwitch({ paired: true, agentId: THIS }, THIS)).toBe(true);
    expect(canOfferWrongWorkspaceSwitch({ paired: true, agentId: THIS }, THIS.toUpperCase())).toBe(
      true,
    );
  });

  it('never offers it for a forged id, an older Desktop or an unpaired runtime', () => {
    // A crafted ?agent_id= names some other runtime; this computer's is linked fine.
    expect(canOfferWrongWorkspaceSwitch({ paired: true, agentId: THIS }, OTHER)).toBe(false);
    expect(canOfferWrongWorkspaceSwitch({ paired: true }, THIS)).toBe(false);
    expect(canOfferWrongWorkspaceSwitch({ paired: false, agentId: THIS }, THIS)).toBe(false);
    expect(canOfferWrongWorkspaceSwitch(null, THIS)).toBe(false);
  });
});
