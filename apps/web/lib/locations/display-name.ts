/**
 * How a building or room name is PRINTED.
 *
 * People type these in a hurry — "penthouse" sits next to "Med closet" and
 * "Room 1" in the same list, which reads as a typo rather than as a place. The
 * stored value is left exactly as entered (it is what they typed, and rename
 * still round-trips); only the display is normalised.
 *
 * A word that already carries an uppercase letter is never touched, so "ICU",
 * "McCarthy Wing" and "3F" survive intact. Short joining words stay lowercase
 * unless they lead, so "hall of records" reads "Hall of Records" rather than
 * "Hall Of Records".
 */
const JOINERS = new Set(['a', 'an', 'and', 'at', 'by', 'for', 'in', 'of', 'on', 'or', 'the', 'to']);

export function displayPlaceName(name: string): string {
  const trimmed = name.trim();
  if (trimmed.length === 0) return trimmed;

  return trimmed
    .split(/(\s+)/)
    .map((part, index) => {
      if (/^\s+$/.test(part) || part.length === 0) return part;
      // Anything the author already capitalised is theirs — don't second-guess
      // an acronym or a deliberately odd spelling.
      if (/[A-Z]/.test(part)) return part;
      if (index > 0 && JOINERS.has(part)) return part;
      return part.charAt(0).toUpperCase() + part.slice(1);
    })
    .join('');
}
