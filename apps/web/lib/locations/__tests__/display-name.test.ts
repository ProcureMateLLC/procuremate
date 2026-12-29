import { describe, expect, it } from 'vitest';
import { displayPlaceName } from '../display-name';

describe('displayPlaceName', () => {
  it('capitalises a name that was typed in a hurry', () => {
    // "penthouse" sitting under "Main building" read as a typo, not a place.
    expect(displayPlaceName('penthouse')).toBe('Penthouse');
    expect(displayPlaceName('kitchen')).toBe('Kitchen');
    expect(displayPlaceName('main building')).toBe('Main Building');
  });

  it('capitalises only the lowercase words, leaving the rest as written', () => {
    expect(displayPlaceName('Main building')).toBe('Main Building');
    expect(displayPlaceName('Break Room')).toBe('Break Room');
  });

  it('never touches a word that already carries a capital', () => {
    // Acronyms and deliberate spellings are the author's, not ours.
    expect(displayPlaceName('ICU')).toBe('ICU');
    expect(displayPlaceName('McCarthy wing')).toBe('McCarthy Wing');
    expect(displayPlaceName('3F storage')).toBe('3F Storage');
  });

  it('keeps joining words lowercase unless they lead', () => {
    expect(displayPlaceName('hall of records')).toBe('Hall of Records');
    expect(displayPlaceName('of counsel')).toBe('Of Counsel');
  });

  it('leaves numbers and punctuation alone', () => {
    expect(displayPlaceName('Room 1')).toBe('Room 1');
    expect(displayPlaceName('  spare room  ')).toBe('Spare Room');
    expect(displayPlaceName('')).toBe('');
  });
});
