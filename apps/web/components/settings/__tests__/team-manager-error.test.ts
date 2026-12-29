import { describe, it, expect } from 'vitest';
import { humanTeamError } from '../team-manager';

describe('humanTeamError', () => {
  it('translates the owner-only remove guard into an actionable sentence', () => {
    expect(humanTeamError('forbidden: only owners can remove members')).toBe(
      'Only an owner can remove a teammate. Ask an owner to do this.',
    );
  });

  it('translates the self-removal guard', () => {
    expect(humanTeamError('cannot remove yourself')).toBe('You can’t remove your own access.');
  });

  it('falls back to a plain role message for other forbidden errors', () => {
    expect(humanTeamError('forbidden: capability')).toBe('Your role can’t make that change.');
  });

  it('passes through a message that is already human', () => {
    expect(humanTeamError('That email is already invited')).toBe('That email is already invited');
  });

  it('has a default when the API sent nothing usable', () => {
    expect(humanTeamError(undefined)).toBe('Update failed');
    expect(humanTeamError('')).toBe('Update failed');
    expect(humanTeamError(42)).toBe('Update failed');
  });
});
