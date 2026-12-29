import { describe, it, expect } from 'vitest';
import { isWorkspaceRole, ROLE_DESCRIPTION, type WorkspaceRole } from '../roles';

const ROLES: WorkspaceRole[] = ['owner', 'manager', 'staff'];

describe('team roles', () => {
  it.each(ROLES)('recognizes the workspace role %s', (role) => {
    expect(isWorkspaceRole(role)).toBe(true);
  });

  it.each([null, undefined, '', 'admin', 'OWNER', 1, {}, ['owner']])(
    'rejects an unknown workspace role: %j',
    (role) => {
      expect(isWorkspaceRole(role)).toBe(false);
    },
  );

  it('has a description for every role', () => {
    for (const role of ROLES) {
      expect(ROLE_DESCRIPTION[role]).toBeTruthy();
    }
  });

  // This copy is shown to an owner while they choose someone's role, so it has
  // to match what the capability table actually grants (20260728012910). It used
  // to promise "view-only … can't make changes" while 0029 granted staff every
  // capability — the assertion encoded that inaccuracy rather than catching it.
  // Both halves are pinned so neither can drift back.
  describe('the staff description matches the capability table', () => {
    const staff = ROLE_DESCRIPTION.staff.toLowerCase();

    it('promises the day-to-day work staff genuinely keep', () => {
      expect(staff).toMatch(/count/);
      expect(staff).toMatch(/inventory/);
      expect(staff).toMatch(/invoice/);
    });

    it('names the three authorities staff genuinely lack', () => {
      expect(staff).toMatch(/approve purchases/);
      expect(staff).toMatch(/vendor/);
      expect(staff).toMatch(/settings/);
    });

    it('no longer claims staff cannot make changes', () => {
      expect(staff).not.toContain('view-only');
    });
  });

  it('describes manager with the same full access as owner', () => {
    expect(ROLE_DESCRIPTION.manager.toLowerCase()).toContain('full access');
    expect(ROLE_DESCRIPTION.owner.toLowerCase()).toContain('full access');
  });
});
